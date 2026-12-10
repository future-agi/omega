import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as FrontModule from "./front.js";
import type { FrontFetch, FrontToolName, FrontToolsOptions } from "./front.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let front: typeof FrontModule;
beforeEach(async () => {
  front ??= await import("./front.js");
});

const TOKEN = "fixture-front-token";
const API = "https://api2.frontapp.com";

interface Recorded {
  readonly method: string;
  readonly url: URL;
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

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: FrontFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      signal: init.signal,
      redirect: init.redirect
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? (answer.json === undefined && status === 204 ? "" : JSON.stringify(answer.json ?? {}));
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<FrontToolsOptions> & { fetch: FrontFetch }): Map<string, ToolDefinition> {
  return new Map(front.createFrontTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: FrontToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: FrontToolName[] = ["front_list_conversations", "front_list_messages", "front_list_comments", "front_list_teammates", "front_list_tags"];
const WRITE_TOOLS: FrontToolName[] = ["front_send_reply", "front_add_comment", "front_assign_conversation", "front_tag_conversation"];
const DELETE_TOOLS: FrontToolName[] = ["front_untag_conversation"];

const CNV = "cnv_1a2b3c";
const INB = "inb_9z8y";
const TEA = "tea_4d5e";
const TAG = "tag_7f8g";

const conversation = (id: string) => ({
  id,
  _links: { self: `${API}/conversations/${id}` },
  subject: "Where is my order?",
  status: "unassigned",
  assignee: null,
  recipient: { handle: "jane@example.com", role: "from", _links: {} },
  tags: [{ id: TAG, name: "billing", highlight: "red", _links: {} }],
  is_private: false,
  created_at: 1700000000,
  custom_fields: { secret: "x" }
});

describe("createFrontTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => front.createFrontTools({})).toThrow(TypeError);
    expect(() => front.createFrontTools({ token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => front.createFrontTools({ token: "" })).toThrow(TypeError);
    expect(() => front.createFrontTools(null as unknown as FrontToolsOptions)).toThrow(TypeError);
    for (const token of [`${TOKEN} x`, `${TOKEN}\u0000`, `${TOKEN}é`]) {
      try {
        front.createFrontTools({ token });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(TOKEN);
      }
    }
    try {
      front.createFrontTools({ token: TOKEN, maxResults: 100000 });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain(TOKEN);
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    for (const value of ["false", "true", 0, 1, null, {}, []]) {
      expect(() => front.createFrontTools({ token: TOKEN, readOnly: value as unknown as boolean }), `readOnly ${String(value)}`).toThrow(TypeError);
      expect(() => front.createFrontTools({ token: TOKEN, allowDelete: value as unknown as boolean }), `allowDelete ${String(value)}`).toThrow(TypeError);
    }
    for (const value of [0, -1, 1.5, 2147483648, Number.NaN, Number.POSITIVE_INFINITY, "5", null]) {
      expect(() => front.createFrontTools({ token: TOKEN, timeoutMs: value as unknown as number }), `timeoutMs ${String(value)}`).toThrow(TypeError);
    }
    expect(() => front.createFrontTools({ token: TOKEN, timeoutMs: 1 })).not.toThrow();
    expect(() => front.createFrontTools({ token: TOKEN, timeoutMs: 2147483647 })).not.toThrow();
    expect(() => front.createFrontTools({ token: TOKEN, maxPages: 0 })).toThrow(TypeError);
    expect(() => front.createFrontTools({ token: TOKEN, maxResults: 0 })).toThrow(TypeError);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { _results: [], _pagination: { next: null } } }));
    const inherited = Object.create({ token: TOKEN, readOnly: true }) as FrontToolsOptions;
    expect(() => front.createFrontTools(inherited)).toThrow(/exactly one/);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false }) as FrontToolsOptions, { token: TOKEN, fetch });
    const map = new Map(front.createFrontTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("front_send_reply")).toBe(true);
    expect(map.has("front_untag_conversation")).toBe(true);
    const input = Object.assign(Object.create({ conversationId: CNV }) as JsonObject, {});
    await expect(run(map, "front_list_messages", input)).rejects.toMatchObject({ code: "invalid_input" });
    await run(map, "front_list_conversations", Object.assign(Object.create({ inboxId: INB, statuses: ["archived"] }) as JsonObject, {}));
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.pathname).toBe("/conversations");
    expect(requests[0]!.url.searchParams.getAll("q[statuses]")).toEqual([]);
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
      expect(annotations.auth, name).toBeDefined();
      expect(annotations.dataClasses, name).toBeDefined();
    }
    const risks: Record<string, string> = {
      front_send_reply: "critical",
      front_add_comment: "high",
      front_assign_conversation: "high",
      front_tag_conversation: "high",
      front_untag_conversation: "critical"
    };
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const tool = map.get(name)!;
      expect(tool.annotations, name).toMatchObject({ destructive: true, openWorld: true, risk: risks[name] });
      expect(tool.annotations!.readOnly, name).toBeUndefined();
      expect(JSON.stringify(tool.annotations), name).not.toContain('"never"');
      expect(tool.annotations!.approval?.mode, name).not.toBe("never");
    }
  });
});

describe("requests", () => {
  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { _results: [] } }));
    await run(tools({ fetch }), "front_list_conversations", {});
    await run(tools({ fetch }), "front_list_conversations", { inboxId: INB, statuses: ["unassigned"] });
    await run(tools({ fetch }), "front_list_teammates", {});
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request.url.origin).toBe(API);
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.headers.Accept).toBe("application/json");
      expect(request.redirect).toBe("manual");
      expect(request.url.href).not.toContain(TOKEN);
      expect(request.body).toBeUndefined();
    }
    expect(requests[0]!.url.pathname).toBe("/conversations");
    expect(requests[1]!.url.pathname).toBe(`/inboxes/${INB}/conversations`);
    expect(requests[1]!.url.search).toContain("q%5Bstatuses%5D=unassigned");
    expect(requests[2]!.url.pathname).toBe("/teammates");
    const { fetch: other, requests: sent } = fakeFetch(() => ({ status: 202, json: { status: "accepted", message_uid: "abc123" } }));
    await run(tools({ fetch: other }), "front_send_reply", { conversationId: CNV, body: "Hello" });
    expect(sent[0]!.headers["Content-Type"]).toBe("application/json");
    expect(JSON.stringify(sent[0]!.body)).not.toContain(TOKEN);
    expect(sent[0]!.url.href).not.toContain(TOKEN);
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { _results: [] } }));
    let n = 0;
    const getToken = vi.fn(async () => `fixture-front-token-${(n += 1)}`);
    const map = new Map(front.createFrontTools({ getToken, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "front_list_teammates", {});
    await run(map, "front_list_teammates", {});
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-front-token-1", "Bearer fixture-front-token-2"]);
    const failing = new Map(front.createFrontTools({ getToken: async () => { throw new Error(`vault down ${TOKEN}`); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "front_list_teammates", {}).catch((e: unknown) => e) as FrontModule.FrontToolError;
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(error.message).not.toContain("vault down");
    expect(error.message).not.toContain(TOKEN);
    expect(requests).toHaveLength(2);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "front_list_teammates", {}, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext))
      .rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    const controller = new AbortController();
    const slow: FrontFetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: slow }), "front_list_teammates", {}, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
  });

  it("times out a request that ignores the signal", async () => {
    vi.useFakeTimers();
    try {
      const deaf: FrontFetch = () => new Promise(() => {});
      const pending = run(tools({ fetch: deaf, timeoutMs: 50 }), "front_list_teammates", {}).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await pending).toMatchObject({ code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("paging", () => {
  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const page = (index: number, next: string | null) => ({
      _results: [conversation(`cnv_a${index}x`), conversation(`cnv_a${index}y`)],
      _pagination: { next }
    });
    const next = (index: number) => `${API}/conversations?limit=2&page_token=tok${index}`;
    const { fetch, requests } = fakeFetch((_request, index) => ({ json: page(index, next(index + 1)) }));
    const result = await run(tools({ fetch, maxResults: 5, maxPages: 10 }), "front_list_conversations", {}) as { conversations: JsonObject[]; truncated: boolean };
    expect(result.conversations.map((c) => c.id)).toEqual(["cnv_a0x", "cnv_a0y", "cnv_a1x", "cnv_a1y", "cnv_a2x"]);
    expect(result.truncated).toBe(true);
    expect(requests).toHaveLength(3);
    expect(requests[0]!.url.searchParams.get("page_token")).toBeNull();
    expect(requests[1]!.url.searchParams.get("page_token")).toBe("tok1");
    expect(requests[2]!.url.searchParams.get("page_token")).toBe("tok2");

    const { fetch: two, requests: pages } = fakeFetch((_request, index) => ({ json: { _results: [conversation(`cnv_b${index}`)], _pagination: { next: next(index + 1) } } }));
    const limited = await run(tools({ fetch: two, maxResults: 100, maxPages: 2 }), "front_list_conversations", { limit: 50 }) as { conversations: JsonObject[]; truncated: boolean };
    expect(pages).toHaveLength(2);
    expect(limited.conversations).toHaveLength(2);
    expect(limited.truncated).toBe(true);

    const { fetch: last } = fakeFetch((_request, index) => ({ json: { _results: [conversation(`cnv_c${index}`)], _pagination: { next: index === 0 ? next(1) : null } } }));
    expect(await run(tools({ fetch: last, maxResults: 100 }), "front_list_conversations", { limit: 50 })).toMatchObject({ truncated: false, conversations: [{ id: "cnv_c0" }, { id: "cnv_c1" }] });

    const { fetch: none } = fakeFetch(() => ({ json: { _results: [conversation("cnv_d0")] } }));
    expect(await run(tools({ fetch: none }), "front_list_conversations", {})).toMatchObject({ truncated: false, conversations: [{ id: "cnv_d0" }] });
  });

  it("refuses a next page link on another origin", async () => {
    for (const link of [
      "https://attacker.example/conversations?page_token=abc",
      "https://api2.frontapp.com.attacker.example/conversations?page_token=abc",
      "http://api2.frontapp.com/conversations?page_token=abc",
      "https://user:pw@api2.frontapp.com/conversations?page_token=abc",
      "https://api2.frontapp.com:8443/conversations?page_token=abc",
      "https://-bad.api.frontapp.com/conversations?page_token=abc",
      "https://api.frontapp.com/conversations?page_token=abc",
      "https://a.b.api.frontapp.com/conversations?page_token=abc",
      "/conversations?page_token=abc"
    ]) {
      const { fetch, requests } = fakeFetch(() => ({ json: { _results: [conversation("cnv_e0")], _pagination: { next: link } } }));
      const result = await run(tools({ fetch }), "front_list_conversations", {}) as { conversations: JsonObject[]; truncated: boolean };
      expect(result.conversations, link).toHaveLength(1);
      expect(result.truncated, link).toBe(true);
      expect(requests, link).toHaveLength(1);
      for (const request of requests) {
        expect(request.url.origin).toBe(API);
        expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      }
    }
  });

  it("front_list_conversations follows _pagination.next only on api2 or one <label>.api.frontapp.com with the same path, and resends just its page_token to api2", async () => {
    const links = [
      `https://acme.api.frontapp.com/conversations?limit=50&page_token=t1&q%5Bstatuses%5D=archived&evil=1`,
      `https://api2.frontapp.com/conversations?page_token=t2`,
      `https://acme-2.api.frontapp.com/conversations?page_token=t3`
    ];
    const { fetch, requests } = fakeFetch((_request, index) => ({
      json: { _results: [conversation(`cnv_f${index}`)], _pagination: { next: links[index] ?? null } }
    }));
    const result = await run(tools({ fetch, maxResults: 50 }), "front_list_conversations", { statuses: ["assigned"], limit: 7 }) as { conversations: JsonObject[] };
    expect(result.conversations).toHaveLength(4);
    expect(requests).toHaveLength(4);
    for (const request of requests) {
      expect(request.url.origin).toBe(API);
      expect(request.url.pathname).toBe("/conversations");
      expect(request.url.searchParams.get("limit")).toBe("7");
      expect(request.url.searchParams.getAll("q[statuses]")).toEqual(["assigned"]);
      expect([...request.url.searchParams.keys()].sort()).toEqual(request.url.searchParams.has("page_token") ? ["limit", "page_token", "q[statuses]"] : ["limit", "q[statuses]"]);
    }
    expect(requests.map((r) => r.url.searchParams.get("page_token"))).toEqual([null, "t1", "t2", "t3"]);

    for (const link of [
      `https://acme.api.frontapp.com/inboxes/${INB}/conversations?page_token=t1`,
      `https://acme.api.frontapp.com/conversations/?page_token=t1`,
      `https://acme.api.frontapp.com/conversations`,
      `https://acme.api.frontapp.com/conversations?page_token=`,
      `https://acme.api.frontapp.com/conversations?page_token=a%2Fb`,
      `https://acme.api.frontapp.com/conversations?page_token=a b`,
      `https://acme.api.frontapp.com/conversations?page_token=${"a".repeat(1025)}`
    ]) {
      const { fetch: bad, requests: seen } = fakeFetch(() => ({ json: { _results: [conversation("cnv_g0")], _pagination: { next: link } } }));
      await run(tools({ fetch: bad }), "front_list_conversations", {});
      expect(seen, link).toHaveLength(1);
    }
    const { fetch: inbox, requests: inboxSeen } = fakeFetch((_request, index) => ({
      json: { _results: [conversation(`cnv_h${index}`)], _pagination: { next: index === 0 ? `https://acme.api.frontapp.com/inboxes/${INB}/conversations?page_token=t1` : null } }
    }));
    await run(tools({ fetch: inbox, maxResults: 50 }), "front_list_conversations", { inboxId: INB });
    expect(inboxSeen.map((r) => r.url.pathname)).toEqual([`/inboxes/${INB}/conversations`, `/inboxes/${INB}/conversations`]);
    expect(inboxSeen[1]!.url.origin).toBe(API);
  });
});

describe("projection", () => {
  it("read tools project compact JSON", async () => {
    const long = "x".repeat(400);
    const { fetch } = fakeFetch((request) => {
      const path = request.url.pathname;
      if (path === "/conversations") {
        return { json: { _results: [{ ...conversation(CNV), subject: long, assignee: { id: TEA, email: "a@example.com", username: "a", _links: {} } }], _pagination: { next: null } } };
      }
      if (path.endsWith("/messages")) {
        return { json: { _results: [{
          id: "msg_1", type: "email", is_inbound: true, created_at: 1700000001, subject: "Hi", blurb: "b".repeat(400),
          author: { id: TEA, email: "a@example.com", first_name: "A" },
          recipients: [{ handle: "jane@example.com", role: "from", _links: {} }],
          body: "<div>Hello&nbsp;<b>Jane</b> &amp; co<br>Line two</div><style>p{color:red}</style><script>alert(1)</script>",
          attachments: [{ url: "https://x" }], _links: {}
        }], _pagination: { next: null } } };
      }
      if (path.endsWith("/comments")) {
        return { json: { _results: [
          { id: "com_1", author: { id: TEA, email: "a@example.com" }, body: "Internal note", posted_at: 1700000002, is_pinned: false, attachments: [] },
          { id: "com_2", author: { id: TEA, email: "a@example.com" }, body: "Second", posted_at: 1700000003, is_pinned: true },
          { id: "com_3", author: { id: TEA, email: "a@example.com" }, body: "Third", posted_at: 1700000004, is_pinned: false }
        ] } };
      }
      if (path === "/teammates") {
        return { json: { _results: [{ id: TEA, email: "a@example.com", username: "a", first_name: "A", last_name: "B", is_admin: true, is_available: true, type: "user", custom_fields: { k: "v" }, _links: {} }] } };
      }
      return { json: { _results: [{ id: TAG, name: "billing", description: null, highlight: "red", is_private: false, _links: {} }], _pagination: { next: null } } };
    });
    const map = tools({ fetch });
    const conversations = await run(map, "front_list_conversations", {}) as { conversations: JsonObject[] };
    expect(conversations.conversations[0]).toEqual({
      id: CNV,
      subject: "x".repeat(300),
      status: "unassigned",
      assignee: { id: TEA, email: "a@example.com" },
      recipient: { handle: "jane@example.com", role: "from" },
      tags: [{ id: TAG, name: "billing" }],
      is_private: false,
      created_at: 1700000000
    });
    const messages = await run(map, "front_list_messages", { conversationId: CNV }) as { messages: JsonObject[] };
    const message = messages.messages[0]!;
    expect(Object.keys(message).sort()).toEqual(["author", "blurb", "body", "created_at", "id", "is_inbound", "recipients", "subject", "type"]);
    expect(message.blurb).toBe("b".repeat(300));
    expect(message.author).toEqual({ id: TEA, email: "a@example.com" });
    expect(message.recipients).toEqual([{ handle: "jane@example.com", role: "from" }]);
    expect(message.body).toBe("Hello Jane & co\nLine two");
    const comments = await run(map, "front_list_comments", { conversationId: CNV, limit: 2 }) as { comments: JsonObject[]; truncated: boolean };
    expect(comments.comments).toEqual([
      { id: "com_1", author: { id: TEA, email: "a@example.com" }, body: "Internal note", posted_at: 1700000002, is_pinned: false },
      { id: "com_2", author: { id: TEA, email: "a@example.com" }, body: "Second", posted_at: 1700000003, is_pinned: true }
    ]);
    expect(comments.truncated).toBe(true);
    const teammates = await run(map, "front_list_teammates", {}) as { teammates: JsonObject[] };
    expect(teammates.teammates[0]).toEqual({ id: TEA, email: "a@example.com", username: "a", first_name: "A", last_name: "B", is_available: true, type: "user" });
    const tags = await run(map, "front_list_tags", {}) as { tags: JsonObject[] };
    expect(tags.tags[0]).toEqual({ id: TAG, name: "billing", description: null, is_private: false });
  });

  it("caps a message body at 4000 characters and the result JSON by whole records", async () => {
    const { fetch } = fakeFetch(() => ({ json: { _results: Array.from({ length: 30 }, (_v, i) => ({ id: `msg_${i}`, type: "email", body: "y".repeat(9000) })), _pagination: { next: null } } }));
    const result = await run(tools({ fetch, maxResults: 30 }), "front_list_messages", { conversationId: CNV, limit: 30 }) as { messages: JsonObject[]; truncated: boolean };
    for (const message of result.messages) expect((message.body as string).length).toBeLessThanOrEqual(4000);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(65_536);
    expect(result.messages.length).toBeLessThan(30);
    expect(result.truncated).toBe(true);
  });
});

describe("writes", () => {
  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.url.pathname.endsWith("/messages")) return { status: 202, json: { status: "accepted", message_uid: "abc123DEF" } };
      if (request.url.pathname.endsWith("/comments")) return { status: 201, json: { id: "com_9", posted_at: 1700000009, body: "Note", author: { id: TEA } } };
      return { status: 204, text: "" };
    });
    const map = tools({ fetch });
    expect(await run(map, "front_send_reply", { conversationId: CNV, body: "Hello", authorId: TEA })).toEqual({ status: "accepted", message_uid: "abc123DEF" });
    expect(await run(map, "front_add_comment", { conversationId: CNV, body: "Note" })).toEqual({ id: "com_9", posted_at: 1700000009 });
    expect(await run(map, "front_assign_conversation", { conversationId: CNV, assigneeId: TEA })).toEqual({ conversationId: CNV, assigneeId: TEA });
    expect(await run(map, "front_assign_conversation", { conversationId: CNV, assigneeId: null })).toEqual({ conversationId: CNV, assigneeId: null });
    expect(await run(map, "front_tag_conversation", { conversationId: CNV, tagIds: [TAG, "tag_2h"] })).toEqual({ conversationId: CNV, tagIds: [TAG, "tag_2h"] });
    expect(await run(map, "front_untag_conversation", { conversationId: CNV, tagIds: [TAG] })).toEqual({ conversationId: CNV, tagIds: [TAG] });
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([
      `POST /conversations/${CNV}/messages`,
      `POST /conversations/${CNV}/comments`,
      `PUT /conversations/${CNV}/assignee`,
      `PUT /conversations/${CNV}/assignee`,
      `POST /conversations/${CNV}/tags`,
      `DELETE /conversations/${CNV}/tags`
    ]);
    expect(requests.map((r) => r.body)).toEqual([
      { body: "Hello", author_id: TEA, options: { archive: false } },
      { body: "Note" },
      { assignee_id: TEA },
      { assignee_id: null },
      { tag_ids: [TAG, "tag_2h"] },
      { tag_ids: [TAG] }
    ]);
    for (const request of requests) {
      expect(request.headers["Content-Type"]).toBe("application/json");
      expect(request.url.search).toBe("");
      expect(request.url.origin).toBe(API);
    }
  });

  it("front_send_reply always sends options.archive false and never forwards to, cc, bcc or channel_id", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 202, json: { status: "accepted", message_uid: "u1" } }));
    const map = tools({ fetch });
    await run(map, "front_send_reply", {
      conversationId: CNV, body: "Hi", to: ["evil@example.com"], cc: ["c@example.com"], bcc: ["b@example.com"],
      channel_id: "cha_1", channelId: "cha_1", subject: "s", options: { archive: true }, archive: true
    });
    await run(map, "front_send_reply", { conversationId: CNV, body: "Hi again" });
    expect(requests).toHaveLength(2);
    expect(requests[0]!.body).toEqual({ body: "Hi", options: { archive: false } });
    expect(requests[1]!.body).toEqual({ body: "Hi again", options: { archive: false } });
    const schema = JSON.stringify(map.get("front_send_reply")!.inputSchema);
    for (const word of ["\"to\"", "\"cc\"", "\"bcc\"", "channel", "archive"]) expect(schema).not.toContain(word);
  });

  it("front refuses alt: aliases and ids that are not a known prefix plus 1-24 lowercase base-36 characters before any request", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { _results: [] }, status: 200 }));
    const map = tools({ fetch });
    const badIds = [
      "alt:email:jane@example.com", "cnv_", "cnv_ABC", "cnv_a/b", "cnv_a%2fb", "cnv_a.b", "cnv_a b", "cnv_a\u0000", "cnv_é",
      `cnv_${"a".repeat(25)}`, "inb_1a2b", "tea_1a2b", "xyz_1a2b", "1a2b", "", "cnv_a?x=1", "cnv_a#x", "cnv_../x", `${CNV}\n`
    ];
    for (const id of badIds) {
      await expect(run(map, "front_list_messages", { conversationId: id }), id).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "front_list_comments", { conversationId: id }), id).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "front_add_comment", { conversationId: id, body: "x" }), id).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "front_list_messages", { conversationId: INB })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "front_list_conversations", { inboxId: CNV })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "front_list_conversations", { inboxId: "alt:name:support" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "front_assign_conversation", { conversationId: CNV, assigneeId: "alt:email:a@example.com" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "front_assign_conversation", { conversationId: CNV, assigneeId: TAG })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "front_assign_conversation", { conversationId: CNV })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "front_send_reply", { conversationId: CNV, body: "x", authorId: "alt:email:a@example.com" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "front_tag_conversation", { conversationId: CNV, tagIds: ["alt:name:x"] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "front_tag_conversation", { conversationId: CNV, tagIds: [] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "front_tag_conversation", { conversationId: CNV, tagIds: [TAG, TAG] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "front_untag_conversation", { conversationId: CNV, tagIds: Array.from({ length: 11 }, (_v, i) => `tag_${i}`) })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
    // A 24-character suffix is the longest accepted.
    await run(map, "front_list_messages", { conversationId: `cnv_${"a1".repeat(12)}` });
    expect(requests).toHaveLength(1);
  });

  it("refuses an id or name that could change the request path, without calling Front", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const body of ["", "x".repeat(10_001), "bad\u0000", "bad\u0007", "bad\u007f"]) {
      await expect(run(map, "front_send_reply", { conversationId: CNV, body }), JSON.stringify(body.slice(0, 5))).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "front_add_comment", { conversationId: CNV, body }), JSON.stringify(body.slice(0, 5))).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "front_send_reply", { conversationId: CNV, body: 5 as unknown as string })).rejects.toMatchObject({ code: "invalid_input" });
    for (const statuses of [[], ["open"], ["assigned", "assigned"], ["assigned", "unassigned", "archived", "trashed", "assigned"], "assigned", [1]]) {
      await expect(run(map, "front_list_conversations", { statuses: statuses as unknown as string[] }), JSON.stringify(statuses)).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const limit of [0, 51, 1.5, "5", -1]) {
      await expect(run(map, "front_list_conversations", { limit: limit as number }), String(limit)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "front_list_teammates", { limit: 101 })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
    const { fetch: ok, requests: sent } = fakeFetch(() => ({ status: 201, json: { id: "com_1", posted_at: 1 } }));
    await run(tools({ fetch: ok }), "front_add_comment", { conversationId: CNV, body: "line one\n\tline two" });
    expect(sent[0]!.body).toEqual({ body: "line one\n\tline two" });
  });
});

describe("errors", () => {
  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const { fetch } = fakeFetch(() => ({
      status: 404,
      json: { _error: { status: 404, title: "Not found", message: `Conversation missing, token ${TOKEN}`, details: ["secret-detail"] } }
    }));
    const error = await run(tools({ fetch }), "front_list_messages", { conversationId: CNV }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(front.FrontToolError);
    expect(error).toMatchObject({ code: "not_found", status: 404 });
    const text = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack ?? ""}`;
    for (const secret of [TOKEN, "Conversation missing", "secret-detail", "Not found"]) expect(text).not.toContain(secret);
    expect((error as Error).message).toBe("Front front_list_messages failed: HTTP 404.");

    const statuses: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [409, "http_error"], [500, "http_error"], [301, "http_error"]];
    for (const [status, code] of statuses) {
      const { fetch: failing } = fakeFetch(() => ({ status, json: { _error: { title: TOKEN, message: TOKEN } } }));
      const failed = await run(tools({ fetch: failing }), "front_list_messages", { conversationId: CNV }).catch((e: unknown) => e) as FrontModule.FrontToolError;
      expect(failed, String(status)).toMatchObject({ code, status });
      expect(failed.message).toBe(`Front front_list_messages failed: HTTP ${status}.`);
    }
    const { fetch: html } = fakeFetch(() => ({ text: "<html>gateway</html>" }));
    await expect(run(tools({ fetch: html }), "front_list_teammates", {})).rejects.toMatchObject({ code: "invalid_response" });
    const { fetch: shape } = fakeFetch(() => ({ json: { nothing: true } }));
    await expect(run(tools({ fetch: shape }), "front_list_teammates", {})).rejects.toMatchObject({ code: "invalid_response" });
    const dropped: FrontFetch = async (url) => { throw new Error(`connect ECONNREFUSED ${url} Bearer ${TOKEN}`); };
    const lost = await run(tools({ fetch: dropped }), "front_list_teammates", {}).catch((e: unknown) => e) as FrontModule.FrontToolError;
    expect(lost).toMatchObject({ code: "http_error" });
    expect(lost.message).not.toContain(TOKEN);
    expect(lost.message).not.toContain("ECONNREFUSED");
  });
});

describe("approval", () => {
  function replyModel() {
    return scriptedModel({ id: "front-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "front_send_reply", arguments: { conversationId: CNV, body: "Your order shipped." } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Front is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 202, json: { status: "accepted", message_uid: "u1" } }));
    const model = replyModel();
    const output = await runAgent({ name: "Inbox", model: model.id, tools: front.createFrontTools({ token: TOKEN, fetch }) }, "Reply to the customer.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "front_send_reply", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool with the reply's critical risk, and calls Front only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 202, json: { status: "accepted", message_uid: "u1" } }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = replyModel();
    const denied = await runAgent({ name: "Inbox", model: model.id, tools: front.createFrontTools({ token: TOKEN, fetch }) }, "Reply to the customer.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "front_send_reply", risk: "critical" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = replyModel();
    const approved = await runAgent({ name: "Inbox", model: model.id, tools: front.createFrontTools({ token: TOKEN, fetch }) }, "Reply to the customer.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { status: "accepted", message_uid: "u1" } });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("POST");
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });

  it("runs a read tool with no approval handler", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { _results: [conversation(CNV)], _pagination: { next: null } } }));
    const model = scriptedModel({ id: "front-read-model", turns: [
      { toolCalls: [{ id: "call-1", name: "front_list_conversations", arguments: { statuses: ["unassigned"] } }] },
      "Found it."
    ] });
    const output = await runAgent({ name: "Inbox", model: model.id, tools: front.createFrontTools({ token: TOKEN, fetch, readOnly: true }) }, "List.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { conversations: [{ id: CNV }] } });
    expect(requests).toHaveLength(1);
  });
});

describe("message text", () => {
  async function bodyText(body: string): Promise<string> {
    const { fetch } = fakeFetch(() => ({ json: { _results: [{ id: "msg_1", type: "email", body }], _pagination: { next: null } } }));
    const result = await run(tools({ fetch }), "front_list_messages", { conversationId: CNV }) as { messages: JsonObject[] };
    return result.messages[0]!.body as string;
  }

  it("keeps a '<' that does not start markup as text", async () => {
    expect(await bodyText("<p>Refund if amount < 50. Otherwise escalate.</p>")).toBe("Refund if amount < 50. Otherwise escalate.");
  });

  it("keeps the rest of the body after a '<' with no closing '>'", async () => {
    expect(await bodyText("<div>Hi</div>Totals <b and more text")).toBe("Hi\nTotals <b and more text");
  });

  it("decodes a body of 200,000 '&' characters in linear time", async () => {
    const amps = "&".repeat(200_000);
    const { fetch } = fakeFetch(() => ({ json: { _results: Array.from({ length: 3 }, (_v, i) => ({ id: `msg_${i}`, type: "email", body: amps })), _pagination: { next: null } } }));
    const started = performance.now();
    const result = await run(tools({ fetch }), "front_list_messages", { conversationId: CNV }) as { messages: JsonObject[] };
    expect(performance.now() - started).toBeLessThan(500);
    expect(result.messages[0]!.body).toBe("&".repeat(4000));
  });
});

describe("write answers", () => {
  it("front_send_reply reports success when Front accepts the reply with a 2xx body that is not JSON", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 202, text: "accepted" }));
    await expect(run(tools({ fetch }), "front_send_reply", { conversationId: CNV, body: "Your order shipped." })).resolves.toEqual({});
    expect(requests).toHaveLength(1);
  });

  it("front_list_teammates states the effective row cap in its description", () => {
    const { fetch } = fakeFetch();
    expect(tools({ fetch }).get("front_list_teammates")!.description).toContain("Returns at most 25 compact records.");
    expect(tools({ fetch, maxResults: 200 }).get("front_list_teammates")!.description).toContain("Returns at most 100 compact records.");
  });
});
