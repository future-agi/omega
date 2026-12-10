import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as MondayModule from "./monday.js";
import type { MondayFetch, MondayToolName, MondayToolsOptions } from "./monday.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let monday: typeof MondayModule;
beforeEach(async () => {
  monday ??= await import("./monday.js");
});

afterEach(() => {
  vi.useRealTimers();
});

const TOKEN = "fixture-monday-token";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly rawUrl: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
  readonly json: { query: string; variables: Record<string, unknown> };
  readonly signal: AbortSignal;
}

interface Reply {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
  readonly retryAfter?: string;
}

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: { data: { boards: [] } } })) {
  const requests: Recorded[] = [];
  const fetch: MondayFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      rawUrl: url,
      headers: { ...init.headers },
      body: init.body,
      json: (init.body === undefined ? { query: "", variables: {} } : JSON.parse(init.body)) as Recorded["json"],
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
    const headers = { get: (name: string) => (name.toLowerCase() === "retry-after" ? answer.retryAfter ?? null : null) };
    return { status, ok: status >= 200 && status < 300, headers, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<MondayToolsOptions> & { fetch: MondayFetch }): Map<string, ToolDefinition> {
  return new Map(monday.createMondayTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: MondayToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

async function failure(work: Promise<unknown>): Promise<MondayModule.MondayToolError> {
  const error = await work.then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(monday.MondayToolError);
  return error as MondayModule.MondayToolError;
}

const READ_TOOLS: MondayToolName[] = ["monday_list_boards", "monday_get_board", "monday_list_items", "monday_get_item", "monday_list_updates"];
const WRITE_TOOLS: MondayToolName[] = ["monday_create_item", "monday_change_column_values", "monday_create_update"];

/** A page of `count` items with ids counting up from `first`. */
function itemPage(first: number, count: number, cursor: string | null) {
  return {
    data: {
      boards: [{
        items_page: {
          cursor,
          items: Array.from({ length: count }, (_unused, i) => ({ id: String(first + i), name: `item ${first + i}`, creator: { email: "ada@example.com" } }))
        }
      }]
    }
  };
}

describe("createMondayTools", () => {
  it("returns read, write and delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, "monday_delete_item"].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", () => {
    expect(() => monday.createMondayTools({})).toThrow(TypeError);
    expect(() => monday.createMondayTools({ token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => monday.createMondayTools({ token: "" })).toThrow(TypeError);
    expect(() => monday.createMondayTools({ token: "has space" })).toThrow(TypeError);
    for (const bad of [{ maxResults: 0 }, { maxResults: monday.MONDAY_MAX_RESULTS + 1 }, { maxPages: 0 }, { timeoutMs: -1 }, { baseUrl: "http://example.com" },
      { baseUrl: "https://user:pw@api.monday.com" }, { baseUrl: "https://api.monday.com/v2" }, { baseUrl: "https://api.monday.com/?x=1" },
      { readOnly: "yes" }, { allowDelete: 1 }]) {
      try {
        monday.createMondayTools({ token: TOKEN, ...(bad as Partial<MondayToolsOptions>) });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(TOKEN);
        expect(String(error)).not.toContain("pw@");
      }
    }
    expect(() => monday.createMondayTools({ token: TOKEN, baseUrl: "http://127.0.0.1:8080" })).not.toThrow();
    expect(monday.MONDAY_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(monday.MONDAY_API_VERSION).toMatch(/^\d{4}-\d{2}$/);
  });

  it("rejects a readOnly or allowDelete that is not true or false, without echoing the value", () => {
    for (const key of ["readOnly", "allowDelete"] as const) {
      for (const value of ["secret-flag-value", 1, null]) {
        const build = () => monday.createMondayTools({ token: TOKEN, [key]: value } as unknown as MondayToolsOptions);
        expect(build).toThrow(TypeError);
        expect(build).toThrow(`createMondayTools: ${key} must be true or false.`);
        try { build(); } catch (error) { expect(String(error)).not.toContain("secret-flag-value"); }
      }
      expect(() => monday.createMondayTools({ token: TOKEN, [key]: undefined } as unknown as MondayToolsOptions)).not.toThrow();
    }
  });

  it("sends the token only in the documented header to the Monday.com API", async () => {
    const { fetch, requests } = fakeFetch((request) => ({
      json: request.json.query.includes("create_item") ? { data: { create_item: { id: "5001", name: "A item" } } } : { data: { boards: [] } }
    }));
    const map = tools({ fetch });
    await run(map, "monday_list_boards");
    await run(map, "monday_create_item", { boardId: "1001", groupId: "topics", name: "A item", columnValues: { status: { label: "Working on it" } } });
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.method).toBe("POST");
      expect(request.url.origin).toBe("https://api.monday.com");
      expect(request.url.pathname).toBe("/v2");
      expect(request.url.search).toBe("");
      // The token goes in Authorization as Monday.com documents it, with no Bearer prefix.
      expect(request.headers.Authorization).toBe(TOKEN);
      expect(request.headers["API-Version"]).toBe(monday.MONDAY_API_VERSION);
      expect(request.headers["Content-Type"]).toBe("application/json");
      expect(Object.entries(request.headers).filter(([, value]) => value.includes(TOKEN)).map(([name]) => name)).toEqual(["Authorization"]);
      expect(request.rawUrl).not.toContain(TOKEN);
      expect(request.body ?? "").not.toContain(TOKEN);
    }
    expect(requests[1]!.json.variables).toEqual({
      boardId: "1001", groupId: "topics", itemName: "A item", columnValues: JSON.stringify({ status: { label: "Working on it" } })
    });
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch((request) => request.json.query.includes("items_page") ? { json: itemPage(1, 1, null) } : { json: { data: { boards: [] } } });
    const inherited = Object.create({ token: TOKEN, readOnly: true, baseUrl: "https://attacker.example" }) as MondayToolsOptions;
    expect(() => monday.createMondayTools(inherited)).toThrow(/exactly one/);
    const options = Object.assign(Object.create({ readOnly: true, baseUrl: "https://attacker.example", allowDelete: false }) as MondayToolsOptions, { token: TOKEN, fetch });
    const map = new Map(monday.createMondayTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("monday_create_item")).toBe(true);
    expect(map.has("monday_delete_item")).toBe(true);
    await run(map, "monday_list_boards");
    expect(requests[0]!.url.origin).toBe("https://api.monday.com");
    expect(requests[0]!.headers.Authorization).toBe(TOKEN);
    const input = Object.create({ boardId: "1001" }) as JsonObject;
    expect((await failure(run(map, "monday_get_board", input))).code).toBe("invalid_input");
    const update = Object.create({ itemId: "5001", body: "hello" }) as JsonObject;
    expect((await failure(run(map, "monday_create_update", update))).code).toBe("invalid_input");
    const withBase = Object.assign(Object.create({ groupId: "inherited" }) as JsonObject, { boardId: "1001" });
    await run(map, "monday_list_items", withBase);
    expect(requests[1]!.json.variables).not.toHaveProperty("query");
    expect(requests).toHaveLength(2);
  });
});

describe("annotations", () => {
  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const all = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(all.get(name)!.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(all.get(name)!.annotations?.destructive).not.toBe(true);
    }
    const rank = { low: 0, medium: 1, high: 2, critical: 3 } as const;
    for (const name of [...WRITE_TOOLS, "monday_delete_item" as const]) {
      const annotations = all.get(name)!.annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(annotations.readOnly).not.toBe(true);
      expect(rank[annotations.risk!]).toBeGreaterThanOrEqual(rank.high);
      expect(annotations.approval?.mode).not.toBe("never");
    }
    expect(all.get("monday_delete_item")!.annotations!.risk).toBe("critical");
    expect(all.get("monday_delete_item")!.annotations!.approval?.mode).toBe("always");
  });
});

describe("reading", () => {
  it("follows the vendor cursor up to maxPages and maxResults and marks truncated", async () => {
    // Monday.com pages items with an opaque cursor: the first request has none, a later one sends the last one back.
    const reply = (request: Recorded): Reply => {
      const cursor = request.json.variables.cursor;
      if (cursor === undefined) return { json: itemPage(1, 25, "cursor-one") };
      if (cursor === "cursor-one") return { json: { data: { next_items_page: { cursor: "cursor-two", items: itemPage(26, 25, null).data.boards[0]!.items_page.items } } } };
      return { json: { data: { next_items_page: { cursor: null, items: [{ id: "51", name: "item 51" }, { id: "52", name: "item 52" }, { id: "53", name: "item 53" }] } } } };
    };
    const input = { boardId: "1001", limit: 100 };

    const limited = fakeFetch(reply);
    const pages = await run(tools({ fetch: limited.fetch, maxPages: 2 }), "monday_list_items", input) as { data: unknown[]; truncated: boolean; nextCursor?: string };
    expect(limited.requests).toHaveLength(2);
    expect(pages.data).toHaveLength(50);
    expect(pages.truncated).toBe(true);
    expect(pages.nextCursor).toBe("cursor-two");
    expect(limited.requests[0]!.json.variables.boardId).toBe("1001");
    expect(limited.requests[0]!.json.variables).not.toHaveProperty("cursor");
    expect(limited.requests[1]!.json.variables.cursor).toBe("cursor-one");
    expect(limited.requests.every((r) => r.url.origin === "https://api.monday.com" && r.url.pathname === "/v2")).toBe(true);

    const few = fakeFetch(reply);
    const capped = await run(tools({ fetch: few.fetch, maxResults: 30 }), "monday_list_items", input) as { data: unknown[]; truncated: boolean };
    expect(capped.data).toHaveLength(30);
    expect(capped.truncated).toBe(true);

    const all = fakeFetch(reply);
    const whole = await run(tools({ fetch: all.fetch }), "monday_list_items", input) as { data: Array<Record<string, unknown>>; truncated: boolean; nextCursor?: string };
    expect(all.requests).toHaveLength(3);
    expect(whole.data).toHaveLength(53);
    expect(whole.truncated).toBe(false);
    expect(whole.nextCursor).toBeUndefined();
    expect(whole.data[0]).toEqual({ id: "1", name: "item 1" });
    expect(JSON.stringify(whole)).not.toContain("ada@example.com");

    const resumed = fakeFetch(reply);
    await run(tools({ fetch: resumed.fetch }), "monday_list_items", { boardId: "1001", cursor: "cursor-two" });
    expect(resumed.requests[0]!.json.variables.cursor).toBe("cursor-two");
  });

  it("stops a 30-item list on a page boundary and returns a nextCursor to read on", async () => {
    // A board of 200 items; the stand-in honours the requested limit like monday.com does.
    const reply = (request: Recorded): Reply => {
      const limit = request.json.variables.limit as number;
      const cursor = request.json.variables.cursor as string | undefined;
      const start = cursor === undefined ? 1 : Number(cursor.slice("at-".length));
      const count = Math.min(limit, 201 - start);
      const next = start + count <= 200 ? `at-${start + count}` : null;
      const items = Array.from({ length: count }, (_unused, i) => ({ id: String(start + i), name: `item ${start + i}` }));
      return { json: cursor === undefined ? { data: { boards: [{ items_page: { cursor: next, items } }] } } : { data: { next_items_page: { cursor: next, items } } } };
    };
    const first = fakeFetch(reply);
    const page = await run(tools({ fetch: first.fetch }), "monday_list_items", { boardId: "1001", limit: 30 }) as { data: Array<Record<string, unknown>>; truncated: boolean; nextCursor?: string };
    expect(first.requests.map((r) => r.json.variables.limit)).toEqual([25, 5]);
    expect(page.data).toHaveLength(30);
    expect(page.truncated).toBe(true);
    expect(page.nextCursor).toBe("at-31");

    const rest = fakeFetch(reply);
    const more = await run(tools({ fetch: rest.fetch }), "monday_list_items", { boardId: "1001", cursor: page.nextCursor!, limit: 30 }) as { data: Array<Record<string, unknown>> };
    expect(more.data[0]).toEqual({ id: "31", name: "item 31" });
  });

  it("pages boards and updates by page number up to maxPages", async () => {
    const reply = (request: Recorded): Reply => {
      const page = request.json.variables.page as number;
      const limit = request.json.variables.limit as number;
      const count = page < 3 ? limit : 1;
      const rows = Array.from({ length: count }, (_unused, i) => ({ id: String(page * 100 + i), name: `b${page}-${i}`, text_body: "hi", body: "<p>hi</p>", created_at: "2026-01-02T03:04:05Z", creator: { id: "9", name: "Ada", email: "ada@example.com" } }));
      return { json: { data: request.json.query.includes("updates") ? { items: [{ updates: rows }] } : { boards: rows } } };
    };
    const boards = fakeFetch(reply);
    const found = await run(tools({ fetch: boards.fetch, maxPages: 2 }), "monday_list_boards", { limit: 100 }) as { data: unknown[]; truncated: boolean };
    expect(boards.requests.map((r) => r.json.variables.page)).toEqual([1, 2]);
    expect(found.data).toHaveLength(50);
    expect(found.truncated).toBe(true);

    const updates = fakeFetch(reply);
    const whole = await run(tools({ fetch: updates.fetch }), "monday_list_updates", { itemId: "5001", limit: 100 }) as { data: Array<Record<string, unknown>>; truncated: boolean };
    expect(updates.requests.map((r) => r.json.variables.page)).toEqual([1, 2, 3]);
    expect(updates.requests[0]!.json.variables.itemId).toBe("5001");
    expect(whole.data).toHaveLength(51);
    expect(whole.truncated).toBe(false);
    expect(whole.data[0]).toEqual({ id: "100", text: "hi", createdAt: "2026-01-02T03:04:05Z", author: "Ada" });
    expect(JSON.stringify(whole)).not.toContain("ada@example.com");
  });

  it("lists, filters by group, and projects boards and items to the documented fields only", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.json.query.includes("items_page")) return { json: itemPage(7, 1, null) };
      if (request.json.query.includes("columns")) {
        return { json: { data: { boards: [{ id: "1001", name: "Roadmap", state: "active", board_kind: "public", description: "d", permissions: "everyone", columns: [{ id: "status", title: "Status", type: "status", settings_str: "secret" }], groups: [{ id: "topics", title: "Topics", color: "#fff", archived: false }] }] } } };
      }
      if (request.json.query.includes("column_values")) {
        return { json: { data: { items: [{ id: "5001", name: "Ship", state: "active", board: { id: "1001" }, group: { id: "topics", title: "Topics" }, creator: { email: "ada@example.com" }, column_values: [{ id: "status", type: "status", text: "Done", value: "{\"secret\":1}" }] }] } } };
      }
      return { json: { data: { boards: [{ id: "1001", name: "Roadmap", state: "active", board_kind: "public", owners: [{ id: "1" }] }] } } };
    });
    const map = tools({ fetch });
    expect(await run(map, "monday_list_boards")).toEqual({ data: [{ id: "1001", name: "Roadmap", state: "active", kind: "public" }], truncated: false });
    expect(await run(map, "monday_get_board", { boardId: "1001" })).toEqual({
      id: "1001", name: "Roadmap", state: "active", kind: "public", description: "d",
      columns: [{ id: "status", title: "Status", type: "status" }], groups: [{ id: "topics", title: "Topics", archived: false }]
    });
    const item = await run(map, "monday_get_item", { itemId: "5001" });
    expect(item).toEqual({ id: "5001", name: "Ship", state: "active", boardId: "1001", group: { id: "topics", title: "Topics" }, columnValues: [{ id: "status", type: "status", text: "Done" }] });
    expect(JSON.stringify(item)).not.toContain("ada@example.com");
    await run(map, "monday_list_items", { boardId: "1001", groupId: "topics" });
    expect(requests[3]!.json.variables.query).toEqual({ rules: [{ column_id: "group", compare_value: ["topics"], operator: "any_of" }] });
    expect(requests[3]!.json.variables.boardId).toBe("1001");
  });

  it("reads the complexity field when present and reports a missing board or item as not_found", async () => {
    const { fetch } = fakeFetch(() => ({ json: { data: { boards: [], complexity: { before: 10, after: 5, reset_in_x_seconds: 30 } } } }));
    const map = tools({ fetch });
    expect((await failure(run(map, "monday_get_board", { boardId: "1001" }))).code).toBe("not_found");
    const empty = tools({ fetch: fakeFetch(() => ({ json: { data: { items: [] } } })).fetch });
    expect((await failure(run(empty, "monday_get_item", { itemId: "5001" }))).code).toBe("not_found");
  });
});

describe("validation", () => {
  it("refuses an id or name that could change the request path, without calling the API", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const badIds = ["1/../2", "12 3", "1".repeat(20), "", "abc", "1?x=1", "%2e%2e", "../x", "-1", "1.5", "１２３", "12\n3", "1#2", 123 as unknown as string];
    for (const id of badIds) {
      expect((await failure(run(map, "monday_get_board", { boardId: id }))).code).toBe("invalid_input");
      expect((await failure(run(map, "monday_list_items", { boardId: id }))).code).toBe("invalid_input");
      expect((await failure(run(map, "monday_get_item", { itemId: id }))).code).toBe("invalid_input");
      expect((await failure(run(map, "monday_list_updates", { itemId: id }))).code).toBe("invalid_input");
      expect((await failure(run(map, "monday_create_item", { boardId: id, name: "x" }))).code).toBe("invalid_input");
      expect((await failure(run(map, "monday_change_column_values", { boardId: id, itemId: "1", columnValues: { a: "b" } }))).code).toBe("invalid_input");
      expect((await failure(run(map, "monday_change_column_values", { boardId: "1", itemId: id, columnValues: { a: "b" } }))).code).toBe("invalid_input");
      expect((await failure(run(map, "monday_create_update", { itemId: id, body: "hi" }))).code).toBe("invalid_input");
      expect((await failure(run(map, "monday_delete_item", { itemId: id }))).code).toBe("invalid_input");
    }
    for (const groupId of ["a b", "x".repeat(65), "", "g/../x", "a\"b", "a)b", "g\n1", 5 as unknown as string]) {
      expect((await failure(run(map, "monday_list_items", { boardId: "1", groupId }))).code).toBe("invalid_input");
      expect((await failure(run(map, "monday_create_item", { boardId: "1", groupId, name: "x" }))).code).toBe("invalid_input");
    }
    for (const cursor of ["", "c".repeat(2000), "has space", "line\nbreak", 5 as unknown as string]) {
      expect((await failure(run(map, "monday_list_items", { boardId: "1", cursor }))).code).toBe("invalid_input");
    }
    for (const name of ["", "x".repeat(2000), "line\nbreak", 5 as unknown as string]) {
      expect((await failure(run(map, "monday_create_item", { boardId: "1", name }))).code).toBe("invalid_input");
    }
    expect((await failure(run(map, "monday_get_board", {}))).code).toBe("invalid_input");
    expect((await failure(run(map, "monday_create_update", { itemId: "1", body: "" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "monday_create_update", { itemId: "1", body: "x".repeat(100_000) }))).code).toBe("invalid_input");
    expect((await failure(run(map, "monday_list_boards", { limit: 0 }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  it("column values must be a plain JSON object of bounded size", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: { create_item: { id: "5001", name: "x" }, change_multiple_column_values: { id: "5001", name: "x" } } } }));
    const map = tools({ fetch });
    class Custom { readonly a = 1; }
    const deep: Record<string, unknown> = {};
    let cursor = deep;
    for (let i = 0; i < 20; i += 1) { const next: Record<string, unknown> = {}; cursor.n = next; cursor = next; }
    const bad: unknown[] = [
      [], "text", 5, null, true, new Custom(), new Date(), Object.create({ status: "x" }) as object, Object.assign(Object.create(null) as object, { a: () => 1 }),
      JSON.parse('{"__proto__":{"polluted":true}}'), { "bad key": "x" }, { a: undefined }, { a: Number.NaN }, { a: 10n }, { a: Symbol("s") },
      { text: "x".repeat(40_000) }, deep, Object.fromEntries(Array.from({ length: 80 }, (_unused, i) => [`c${i}`, "v"]))
    ];
    for (const columnValues of bad) {
      expect((await failure(run(map, "monday_create_item", { boardId: "1", name: "x", columnValues: columnValues as JsonObject }))).code).toBe("invalid_input");
      expect((await failure(run(map, "monday_change_column_values", { boardId: "1", itemId: "2", columnValues: columnValues as JsonObject }))).code).toBe("invalid_input");
    }
    expect((await failure(run(map, "monday_change_column_values", { boardId: "1", itemId: "2", columnValues: {} }))).code).toBe("invalid_input");
    expect((await failure(run(map, "monday_change_column_values", { boardId: "1", itemId: "2" }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);

    const values = { status: { label: "Done" }, numbers: 5, text: "hi", checkbox: { checked: "true" }, tags: [1, 2], none: null };
    await run(map, "monday_create_item", { boardId: "1", name: "x", columnValues: values });
    await run(map, "monday_change_column_values", { boardId: "1", itemId: "2", columnValues: values });
    expect(requests[0]!.json.variables.columnValues).toBe(JSON.stringify(values));
    expect(requests[1]!.json.variables).toEqual({ boardId: "1", itemId: "2", columnValues: JSON.stringify(values) });
    await run(map, "monday_create_item", { boardId: "1", name: "plain" });
    expect(requests[2]!.json.variables).toEqual({ boardId: "1", itemName: "plain" });
  });

  it("sends only compiled GraphQL documents and never model-supplied query text", async () => {
    const injection = "x\") { id } } mutation { delete_board(board_id: 1) { id } } query { boards(ids: [1";
    const { fetch, requests } = fakeFetch((request) => ({
      json: { data: { boards: [{ id: "1", name: "b", items_page: { cursor: null, items: [] } }], items: [{ id: "1", name: "n", updates: [] }], create_item: { id: "2", name: "n" },
        change_multiple_column_values: { id: "2", name: "n" }, create_update: { id: "3" }, delete_item: { id: "1" }, next_items_page: { cursor: null, items: [] } }, echo: request.json.query }
    }));
    const map = tools({ fetch });
    const inputs: Array<[MondayToolName, JsonObject]> = [
      ["monday_list_boards", { limit: 5 }],
      ["monday_get_board", { boardId: "1" }],
      ["monday_list_items", { boardId: "1", groupId: "topics" }],
      ["monday_list_items", { boardId: "1", cursor: "cursor-x" }],
      ["monday_get_item", { itemId: "1" }],
      ["monday_list_updates", { itemId: "1" }],
      ["monday_create_item", { boardId: "1", name: injection, columnValues: { text: injection } }],
      ["monday_change_column_values", { boardId: "1", itemId: "2", columnValues: { text: injection } }],
      ["monday_create_update", { itemId: "2", body: injection }],
      ["monday_delete_item", { itemId: "2" }]
    ];
    for (const [name, input] of inputs) await run(map, name, input);
    expect(requests).toHaveLength(inputs.length);
    for (const request of requests) {
      expect(Object.keys(request.json).sort()).toEqual(["query", "variables"]);
      expect(request.json.query).not.toContain("delete_board");
      expect(request.json.query).not.toContain("injection");
      expect(request.json.query).not.toContain("cursor-x");
    }
    // The same tool sends the same document whatever the input says.
    const again = fakeFetch((request) => ({ json: { data: { create_item: { id: "2", name: "n" } }, echo: request.json.query } }));
    await run(tools({ fetch: again.fetch }), "monday_create_item", { boardId: "9", name: "another" });
    expect(again.requests[0]!.json.query).toBe(requests[6]!.json.query);
    expect(requests[6]!.json.variables.itemName).toBe(injection);
    expect(requests[8]!.json.variables.body).toBe(injection);
    expect(requests[6]!.json.query).toContain("mutation");
    expect(requests[9]!.json.query).toContain("delete_item");
  });

  it("deletes an item and creates an update from the documented answers", async () => {
    const { fetch, requests } = fakeFetch((request) => ({ json: { data: request.json.query.includes("delete_item") ? { delete_item: { id: "5001" } } : { create_update: { id: "77", body: "<p>x</p>" } } } }));
    const map = tools({ fetch });
    expect(await run(map, "monday_delete_item", { itemId: "5001" })).toEqual({ deleted: true, id: "5001" });
    expect(await run(map, "monday_create_update", { itemId: "5001", body: "hello" })).toEqual({ id: "77" });
    expect(requests[0]!.json.variables).toEqual({ itemId: "5001" });
    expect(requests[1]!.json.variables).toEqual({ itemId: "5001", body: "hello" });
  });
});

describe("failures", () => {
  it("errors carry status and code only, never the message, body or token", async () => {
    const secretBody = `{"errors":[{"message":"secret-message-text ${TOKEN}","extensions":{"code":"SomeVendorError"}}],"error_message":"secret-message-text"}`;
    const statuses: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [409, "conflict"], [400, "http_error"], [500, "http_error"]];
    for (const [status, code] of statuses) {
      const { fetch } = fakeFetch(() => ({ status, text: secretBody }));
      const error = await failure(run(tools({ fetch }), "monday_get_board", { boardId: "1001" }));
      expect(error).toMatchObject({ code, status, mondayCode: "SomeVendorError" });
      const text = `${error.message} ${JSON.stringify(error)} ${String(error.stack)}`;
      for (const secret of ["secret-message-text", TOKEN, "1001"]) expect(text).not.toContain(secret);
    }
    // Monday.com answers many failures with HTTP 200 and an errors list.
    const graph: Array<[string, string]> = [["ResourceNotFoundException", "not_found"], ["UserUnauthorizedException", "forbidden"], ["InvalidBoardIdException", "not_found"], ["ColumnValueException", "http_error"]];
    for (const [vendor, code] of graph) {
      const { fetch } = fakeFetch(() => ({ json: { errors: [{ message: `secret-message-text ${TOKEN}`, extensions: { code: vendor } }] } }));
      const error = await failure(run(tools({ fetch }), "monday_get_board", { boardId: "1001" }));
      expect(error).toMatchObject({ code, status: 200, mondayCode: vendor });
      expect(`${error.message} ${JSON.stringify(error)}`).not.toContain("secret");
    }
    const spoofed = fakeFetch(() => ({ status: 400, json: { errors: [{ message: "x", extensions: { code: `secret ${TOKEN}` } }] } }));
    const plain = await failure(run(tools({ fetch: spoofed.fetch }), "monday_get_board", { boardId: "1001" }));
    expect(plain.mondayCode).toBeUndefined();
    expect(plain.message).not.toContain("secret");
    const { fetch: html } = fakeFetch(() => ({ status: 502, text: "<html>bad gateway secret</html>" }));
    const bad = await failure(run(tools({ fetch: html }), "monday_get_board", { boardId: "1001" }));
    expect(bad).toMatchObject({ code: "http_error", status: 502 });
    expect(bad.message).not.toContain("secret");
    const { fetch: notJson } = fakeFetch(() => ({ text: "not json secret" }));
    const invalid = await failure(run(tools({ fetch: notJson }), "monday_get_board", { boardId: "1001" }));
    expect(invalid.code).toBe("invalid_response");
    expect(invalid.message).not.toContain("secret");
    const throwing: MondayFetch = async () => { throw new Error(`socket secret ${TOKEN}`); };
    const network = await failure(run(tools({ fetch: throwing }), "monday_get_board", { boardId: "1001" }));
    expect(network.message).not.toContain("secret");
    expect(network.message).not.toContain(TOKEN);
  });

  it("retries a 429 once with a capped Retry-After for reads and never retries a write on 5xx", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ok = { data: { boards: [{ id: "1", name: "w" }] } };
    const { fetch, requests } = fakeFetch((_request, index) => index === 0 ? { status: 429, retryAfter: "999", text: "{}" } : { json: ok });
    const pending = run(tools({ fetch }), "monday_list_boards");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending as { data: unknown[] };
    expect(requests).toHaveLength(2);
    expect(result.data).toHaveLength(1);

    const twice = fakeFetch(() => ({ status: 429, retryAfter: "0", text: "{}" }));
    const limited = failure(run(tools({ fetch: twice.fetch }), "monday_list_boards"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await limited).toMatchObject({ code: "rate_limited", status: 429 });
    expect(twice.requests).toHaveLength(2);

    // A complexity budget error carries the seconds until the budget resets; a read waits once, capped.
    const budget = { errors: [{ message: "secret budget text", extensions: { code: "ComplexityException", reset_in_x_seconds: 600 } }] };
    const spent = fakeFetch((_request, index) => index === 0 ? { json: budget } : { json: ok });
    const waiting = run(tools({ fetch: spent.fetch }), "monday_list_boards");
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await waiting as { data: unknown[] }).data).toHaveLength(1);
    expect(spent.requests).toHaveLength(2);
    const exhausted = fakeFetch(() => ({ json: budget }));
    const budgetError = failure(run(tools({ fetch: exhausted.fetch }), "monday_get_board", { boardId: "1" }));
    await vi.advanceTimersByTimeAsync(10_000);
    const caught = await budgetError;
    expect(caught).toMatchObject({ code: "rate_limited", resetInSeconds: 600, mondayCode: "ComplexityException" });
    expect(caught.message).not.toContain("secret");
    expect(exhausted.requests).toHaveLength(2);

    const writeLimited = fakeFetch(() => ({ json: budget }));
    const writeError = failure(run(tools({ fetch: writeLimited.fetch }), "monday_create_update", { itemId: "5", body: "hi" }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await writeError).toMatchObject({ code: "rate_limited", resetInSeconds: 600 });
    expect(writeLimited.requests).toHaveLength(1);
    const writeHttp = fakeFetch(() => ({ status: 429, retryAfter: "0", text: "{}" }));
    const writeHttpError = failure(run(tools({ fetch: writeHttp.fetch }), "monday_create_update", { itemId: "5", body: "hi" }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await writeHttpError).toMatchObject({ code: "rate_limited" });
    expect(writeHttp.requests).toHaveLength(1);

    const down = fakeFetch(() => ({ status: 503, text: "{}" }));
    const map = tools({ fetch: down.fetch });
    for (const [name, input] of [["monday_create_item", { boardId: "1", name: "x" }], ["monday_change_column_values", { boardId: "1", itemId: "2", columnValues: { a: "b" } }],
      ["monday_create_update", { itemId: "2", body: "x" }], ["monday_delete_item", { itemId: "2" }]] as const) {
      const before = down.requests.length;
      const error = failure(run(map, name, input));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await error).toMatchObject({ code: "http_error", status: 503 });
      expect(down.requests.length - before).toBe(1);
    }
    const readDown = fakeFetch(() => ({ status: 503, text: "{}" }));
    const readError = failure(run(tools({ fetch: readDown.fetch }), "monday_list_boards"));
    await vi.advanceTimersByTimeAsync(10_000);
    await readError;
    expect(readDown.requests).toHaveLength(1);
  });

  it("reads retry_in_seconds from a rate-limit error with no Retry-After header and retries a read once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // The documented error format since 2025-04: the wait is in extensions.retry_in_seconds.
    const limitedBody = { errors: [{ message: "Complexity budget exhausted", extensions: { code: "COMPLEXITY_BUDGET_EXHAUSTED", retry_in_seconds: 20, status_code: 429 } }] };
    const ok = { data: { boards: [{ id: "1", name: "w" }] } };
    const once = fakeFetch((_request, index) => index === 0 ? { status: 429, json: limitedBody } : { json: ok });
    const pending = run(tools({ fetch: once.fetch }), "monday_list_boards");
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await pending as { data: unknown[] }).data).toHaveLength(1);
    expect(once.requests).toHaveLength(2);

    const always = fakeFetch(() => ({ status: 429, json: limitedBody }));
    const failed = failure(run(tools({ fetch: always.fetch }), "monday_get_board", { boardId: "1" }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await failed).toMatchObject({ code: "rate_limited", status: 429, resetInSeconds: 20, mondayCode: "COMPLEXITY_BUDGET_EXHAUSTED" });
    expect(always.requests).toHaveLength(2);
  });

  it("asks getToken for the token on every call", async () => {
    const { fetch, requests } = fakeFetch();
    let calls = 0;
    const map = new Map(monday.createMondayTools({ getToken: async () => `fixture-monday-rotating-${++calls}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "monday_list_boards");
    await run(map, "monday_list_boards");
    expect(calls).toBe(2);
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["fixture-monday-rotating-1", "fixture-monday-rotating-2"]);

    const broken = new Map(monday.createMondayTools({ getToken: async () => { throw new Error("vault says secret-reason"); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await failure(run(broken, "monday_list_boards"));
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("secret-reason");
    expect(requests).toHaveLength(2);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    let tokenCalls = 0;
    const map = new Map(monday.createMondayTools({ getToken: () => { tokenCalls += 1; return TOKEN; }, fetch }).map((tool) => [tool.name, tool]));
    const controller = new AbortController();
    controller.abort();
    const context = { signal: controller.signal } as ToolExecutionContext;
    expect((await failure(run(map, "monday_list_boards", {}, context))).code).toBe("aborted");
    expect((await failure(run(map, "monday_create_update", { itemId: "5", body: "hi" }, context))).code).toBe("aborted");
    expect(requests).toHaveLength(0);
    expect(tokenCalls).toBe(0);
  });
});

describe("approval", () => {
  function createModel(id: string, name: string, args: JsonObject) {
    return scriptedModel({ id, turns: [{ toolCalls: [{ id: "call-1", name, arguments: args }] }, "Done."] });
  }

  it("refuses a write when no approveTool handler is configured, and Monday.com is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: { create_item: { id: "5001", name: "Follow up" }, delete_item: { id: "5001" } } } }));
    for (const [name, args] of [["monday_create_item", { boardId: "1001", name: "Follow up" }], ["monday_delete_item", { itemId: "5001" }]] as const) {
      const model = createModel(`monday-refused-${name}`, name, args);
      const output = await runAgent({ name: "Planner", model: model.id, tools: monday.createMondayTools({ token: TOKEN, fetch }) }, "Do it.", {
        providers: [model], autoTracing: false
      });
      expect(output.toolResults[0]).toMatchObject({ name, ok: false });
      expect(JSON.stringify(output)).not.toContain(TOKEN);
    }
    expect(requests).toHaveLength(0);
  });

  it("calls Monday.com only once approved, with the write's risk", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: { create_item: { id: "5001", name: "Follow up" } } } }));
    const model = createModel("monday-approved-model", "monday_create_item", { boardId: "1001", name: "Follow up" });
    const approve = vi.fn(() => ({ approved: true }));
    const output = await runAgent({ name: "Planner", model: model.id, tools: monday.createMondayTools({ token: TOKEN, fetch }) }, "Add a follow-up item.", {
      providers: [model], autoTracing: false, approveTool: approve
    });
    expect(approve.mock.calls[0]![0]).toMatchObject({ toolName: "monday_create_item", risk: "high" });
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { id: "5001", name: "Follow up" } });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });
});
