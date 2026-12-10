import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime } from "../runtime.js";
import { ProviderRegistry } from "../models.js";
import { ToolRegistry } from "../tools.js";
import { InMemoryTraceSink } from "../tracing.js";
import type { AgentSpec, JsonObject, JsonValue, ToolApprovalRequest, ToolDefinition, ToolExecutionContext } from "../types.js";

// Loaded by name so that, before the connector exists, every test fails by its own name.
const connector: Record<string, unknown> = await import("./notion.js").catch(() => ({}));
type Factory = (options: Record<string, unknown>) => ToolDefinition[];
function createNotionTools(options: Record<string, unknown>): ToolDefinition[] {
  const factory = connector.createNotionTools;
  if (typeof factory !== "function") throw new Error("createNotionTools is not exported from ./notion.js");
  return (factory as Factory)(options);
}

const TOKEN = "test-notion-token";
const API = "https://api.notion.com/v1";
const PAGE = "11111111-2222-3333-4444-555555555555";
const SOURCE = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const BLOCK = "99999999-8888-7777-6666-555555555555";
const READ_TOOLS = ["notion_search", "notion_get_page", "notion_query_database"];
const WRITE_TOOLS = ["notion_create_page", "notion_append_blocks", "notion_update_page"];

interface Recorded {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}
type Reply = { status?: number; json?: unknown; text?: string };

function fakeFetch(reply: (call: Recorded) => Reply | Promise<Reply>) {
  const calls: Recorded[] = [];
  const fetch = vi.fn(async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {}) => {
    const call: Recorded = {
      url, method: init.method ?? "GET", headers: { ...(init.headers ?? {}) },
      body: init.body === undefined ? undefined : JSON.parse(init.body)
    };
    calls.push(call);
    const answer = await reply(call);
    const status = answer.status ?? 200;
    return new Response(answer.text ?? JSON.stringify(answer.json ?? {}), {
      status, headers: { "content-type": "application/json" }
    });
  });
  return { fetch, calls };
}

function text(content: string) {
  return { type: "text", text: { content, link: null }, plain_text: content, href: null };
}

function pageRecord(id = PAGE, title = "Launch plan", extra: Record<string, unknown> = {}) {
  return {
    object: "page", id, url: `https://www.notion.so/Launch-plan-${id.replaceAll("-", "")}`,
    last_edited_time: "2026-11-01T09:00:00.000Z",
    parent: { type: "workspace", workspace: true },
    properties: { title: { id: "title", type: "title", title: [text(title)] } },
    ...extra
  };
}

function tools(options: Record<string, unknown> = {}, reply: (call: Recorded) => Reply | Promise<Reply> = () => ({ json: {} })) {
  const fake = fakeFetch(reply);
  const list = createNotionTools({ token: TOKEN, fetch: fake.fetch, ...options });
  const byName = (name: string) => {
    const tool = list.find((item) => item.name === name);
    if (tool === undefined) throw new Error(`no tool ${name}`);
    return tool;
  };
  const call = async (name: string, input: JsonObject, context: Partial<ToolExecutionContext> = {}) =>
    await byName(name).execute(input, context as ToolExecutionContext) as JsonValue;
  return { list, byName, call, ...fake };
}

describe("createNotionTools", () => {
  it("exports the factory and a payload-free error class", () => {
    expect(typeof connector.createNotionTools).toBe("function");
    expect(typeof connector.NotionApiError).toBe("function");
  });

  it("returns the read and write tools by name", () => {
    expect(tools().list.map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
  });

  it("needs a token or a getToken callback, and only one of them", () => {
    expect(() => createNotionTools({})).toThrow(/token or getToken/);
    expect(() => createNotionTools({ token: "  " })).toThrow(/token or getToken/);
    expect(() => createNotionTools({ token: TOKEN, getToken: () => TOKEN })).toThrow(/not both/);
    // An inherited token is not an option.
    expect(() => createNotionTools(Object.create({ token: TOKEN }) as Record<string, unknown>)).toThrow(/token or getToken/);
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => createNotionTools({ token: TOKEN, timeoutMs: bad })).toThrow(/timeoutMs/);
      expect(() => createNotionTools({ token: TOKEN, maxBlocks: bad })).toThrow(/maxBlocks/);
    }
    expect(() => createNotionTools({ token: TOKEN, maxDepth: 9 })).toThrow(/maxDepth/);
    try { createNotionTools({ token: TOKEN, getToken: () => TOKEN }); }
    catch (error) { expect(String(error)).not.toContain(TOKEN); }
  });

  it("marks read tools read-only and low risk, and write tools destructive and high risk", () => {
    const { byName } = tools();
    for (const name of READ_TOOLS) {
      const annotations = byName(name).annotations!;
      expect(annotations).toMatchObject({ readOnly: true, openWorld: true, risk: "low" });
      expect(annotations.destructive).not.toBe(true);
      expect(annotations.auth).toEqual([expect.objectContaining({ type: "http", scheme: "bearer" })]);
    }
    for (const name of WRITE_TOOLS) {
      const annotations = byName(name).annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true, risk: "high" });
      expect(annotations.readOnly).not.toBe(true);
      expect(annotations.approval?.mode).not.toBe("never");
      expect(annotations.auth).toEqual([expect.objectContaining({ type: "http", scheme: "bearer" })]);
      expect(annotations.dataClasses?.length).toBeGreaterThan(0);
    }
  });

  it("sends the token only in the authorization header, with a pinned Notion-Version", async () => {
    const { call, calls } = tools({}, () => ({ json: { object: "list", results: [], next_cursor: null, has_more: false } }));
    await call("notion_search", { query: "plan" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers).toMatchObject({
      authorization: `Bearer ${TOKEN}`, "notion-version": "2026-03-11", "content-type": "application/json"
    });
    expect(calls[0]!.url).not.toContain(TOKEN);
    expect(JSON.stringify(calls[0]!.body)).not.toContain(TOKEN);
  });

  it("asks getToken for the token on every request", async () => {
    const getToken = vi.fn(async () => TOKEN);
    const { call, calls } = tools({ token: undefined, getToken }, () => ({ json: { object: "list", results: [], next_cursor: null, has_more: false } }));
    await call("notion_search", {});
    await call("notion_search", {});
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(calls.map((item) => item.headers.authorization)).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
  });

  it("does not repeat a getToken failure's message", async () => {
    const { call, calls } = tools({ token: undefined, getToken: () => { throw new Error(`vault said ${TOKEN}`); } });
    const failure = await call("notion_search", {}).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toMatch(/notion_search: the Notion token is unavailable/);
    expect(String(failure)).not.toContain(TOKEN);
    expect(calls).toHaveLength(0);
  });
});

describe("read tools", () => {
  it("notion_search posts the query and filter and returns compact results with the cursor", async () => {
    const { call, calls } = tools({}, () => ({ json: {
      object: "list", next_cursor: "cursor-2", has_more: true,
      results: [
        pageRecord(),
        { object: "data_source", id: SOURCE, url: "https://www.notion.so/Tasks", last_edited_time: "2026-11-02T00:00:00.000Z",
          title: [text("Tasks")], properties: {} }
      ]
    } }));
    const result = await call("notion_search", { query: "launch", filter: "page", page_size: 2, start_cursor: "cursor-1" });
    expect(calls).toEqual([expect.objectContaining({
      url: `${API}/search`, method: "POST",
      body: { query: "launch", filter: { property: "object", value: "page" }, page_size: 2, start_cursor: "cursor-1" }
    })]);
    expect(result).toEqual({
      results: [
        { object: "page", id: PAGE, title: "Launch plan", url: pageRecord().url, last_edited_time: "2026-11-01T09:00:00.000Z" },
        { object: "data_source", id: SOURCE, title: "Tasks", url: "https://www.notion.so/Tasks", last_edited_time: "2026-11-02T00:00:00.000Z" }
      ],
      next_cursor: "cursor-2", has_more: true
    });
  });

  it("notion_search sends 10 results per page by default and refuses a page size over 100", async () => {
    const { call, calls } = tools({}, () => ({ json: { object: "list", results: [], next_cursor: null, has_more: false } }));
    await call("notion_search", {});
    expect(calls[0]!.body).toEqual({ page_size: 10 });
    for (const page_size of [0, 101, 2.5, "10"]) {
      await expect(call("notion_search", { page_size } as JsonObject)).rejects.toThrow(/page_size/);
    }
    await expect(call("notion_search", { filter: "user" })).rejects.toThrow(/filter/);
    // Databases are searched by their data sources.
    await expect(call("notion_search", { filter: "database" })).rejects.toThrow(/filter must be "page" or "data_source"/);
    expect(calls).toHaveLength(1);
  });

  it("notion_get_page reads the properties and the block tree as plain text, following cursors", async () => {
    const { call, calls } = tools({}, (request) => {
      if (request.url === `${API}/pages/${PAGE}`) {
        return { json: pageRecord(PAGE, "Launch plan", { properties: {
          title: { type: "title", title: [text("Launch "), text("plan")] },
          Status: { type: "status", status: { name: "In progress" } },
          Tags: { type: "multi_select", multi_select: [{ name: "q4" }, { name: "web" }] },
          Due: { type: "date", date: { start: "2026-12-01", end: null } },
          Done: { type: "checkbox", checkbox: false },
          Points: { type: "number", number: 5 }
        } }) };
      }
      if (request.url === `${API}/blocks/${PAGE}/children?page_size=100`) {
        return { json: { object: "list", has_more: true, next_cursor: "c2", results: [
          { object: "block", id: "b1", type: "heading_1", has_children: false, heading_1: { rich_text: [text("Plan")] } },
          { object: "block", id: "b2", type: "bulleted_list_item", has_children: true, bulleted_list_item: { rich_text: [text("Step one")] } },
          { object: "block", id: "b3", type: "to_do", has_children: false, to_do: { rich_text: [text("Done")], checked: true } }
        ] } };
      }
      if (request.url === `${API}/blocks/b2/children?page_size=100`) {
        return { json: { object: "list", has_more: false, next_cursor: null, results: [
          { object: "block", id: "b4", type: "paragraph", has_children: false, paragraph: { rich_text: [text("detail")] } }
        ] } };
      }
      if (request.url === `${API}/blocks/${PAGE}/children?page_size=100&start_cursor=c2`) {
        return { json: { object: "list", has_more: false, next_cursor: null, results: [
          { object: "block", id: "b5", type: "paragraph", has_children: false, paragraph: { rich_text: [text("End")] } },
          { object: "block", id: "b6", type: "divider", has_children: false, divider: {} }
        ] } };
      }
      return { status: 404, json: { object: "error", status: 404, code: "object_not_found", message: "missing" } };
    });
    const result = await call("notion_get_page", { page_id: PAGE });
    expect(calls.map((item) => [item.method, item.url])).toEqual([
      ["GET", `${API}/pages/${PAGE}`],
      ["GET", `${API}/blocks/${PAGE}/children?page_size=100`],
      ["GET", `${API}/blocks/b2/children?page_size=100`],
      ["GET", `${API}/blocks/${PAGE}/children?page_size=100&start_cursor=c2`]
    ]);
    expect(result).toEqual({
      id: PAGE, title: "Launch plan", url: pageRecord().url, last_edited_time: "2026-11-01T09:00:00.000Z",
      properties: { title: "Launch plan", Status: "In progress", Tags: ["q4", "web"], Due: "2026-12-01", Done: false, Points: 5 },
      text: "# Plan\n- Step one\n  detail\n[x] Done\nEnd",
      blocks: 6, truncated: false
    });
  });

  it("notion_get_page stops at maxBlocks, maxDepth and maxTextChars and says it stopped", async () => {
    const nested = (id: string) => ({ object: "block", id, type: "paragraph", has_children: true, paragraph: { rich_text: [text(`text ${id}`)] } });
    const reply = (request: Recorded): Reply => {
      if (request.url === `${API}/pages/${PAGE}`) return { json: pageRecord() };
      const parent = /blocks\/([^/]+)\/children/.exec(request.url)?.[1] ?? "";
      return { json: { object: "list", has_more: false, next_cursor: null, results: [nested(`${parent}-a`), nested(`${parent}-b`)] } };
    };
    const shallow = tools({ maxDepth: 0 }, reply);
    expect(await shallow.call("notion_get_page", { page_id: PAGE })).toMatchObject({
      text: `text ${PAGE}-a\ntext ${PAGE}-b`, blocks: 2, truncated: true
    });
    expect(shallow.calls).toHaveLength(2);

    const few = tools({ maxBlocks: 3 }, reply);
    const capped = await few.call("notion_get_page", { page_id: PAGE }) as JsonObject;
    expect(capped).toMatchObject({ blocks: 3, truncated: true });

    const short = tools({ maxDepth: 0, maxTextChars: 8 }, reply);
    expect(await short.call("notion_get_page", { page_id: PAGE })).toMatchObject({ text: "text 111", truncated: true });
  });

  it("notion_query_database posts the filter and sorts and projects each row's properties", async () => {
    const { call, calls } = tools({}, () => ({ json: { object: "list", has_more: false, next_cursor: null, results: [
      pageRecord(PAGE, "Fix login", { properties: {
        Name: { type: "title", title: [text("Fix login")] },
        Owner: { type: "people", people: [{ object: "user", id: "u1", name: "Ada" }] },
        Link: { type: "url", url: "https://example.com/issue/1" },
        Note: { type: "rich_text", rich_text: [text("urgent")] },
        Score: { type: "formula", formula: { type: "number", number: 7 } },
        Blocked: { type: "relation", relation: [{ id: "r1" }] }
      } })
    ] } }));
    const filter = { property: "Status", status: { equals: "Open" } };
    const sorts = [{ property: "Due", direction: "ascending" }];
    const result = await call("notion_query_database", { data_source_id: SOURCE, filter, sorts, page_size: 5 });
    expect(calls).toEqual([expect.objectContaining({
      url: `${API}/data_sources/${SOURCE}/query`, method: "POST", body: { filter, sorts, page_size: 5 }
    })]);
    expect(result).toEqual({
      results: [{
        id: PAGE, title: "Fix login", url: pageRecord().url, last_edited_time: "2026-11-01T09:00:00.000Z",
        properties: { Name: "Fix login", Owner: ["Ada"], Link: "https://example.com/issue/1", Note: "urgent", Score: 7, Blocked: ["r1"] }
      }],
      next_cursor: null, has_more: false
    });
  });
});

describe("write tools", () => {
  it("notion_create_page under a page sends the title and the content blocks", async () => {
    const { call, calls } = tools({}, () => ({ json: pageRecord(PAGE, "Notes") }));
    const result = await call("notion_create_page", {
      parent_page_id: BLOCK, title: "Notes",
      content: [{ type: "heading_2", text: "Agenda" }, { type: "bulleted_list_item", text: "Budget" }, { type: "paragraph", text: "Hello" }]
    });
    expect(calls).toEqual([expect.objectContaining({ url: `${API}/pages`, method: "POST", body: {
      parent: { page_id: BLOCK },
      properties: { title: { title: [{ type: "text", text: { content: "Notes" } }] } },
      children: [
        { object: "block", type: "heading_2", heading_2: { rich_text: [{ type: "text", text: { content: "Agenda" } }] } },
        { object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: [{ type: "text", text: { content: "Budget" } }] } },
        { object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: "Hello" } }] } }
      ]
    } })]);
    expect(result).toEqual({ id: PAGE, title: "Notes", url: pageRecord().url });
  });

  it("notion_create_page in a data source puts the title under title_property and keeps the other properties", async () => {
    const { call, calls } = tools({}, () => ({ json: pageRecord(PAGE, "Fix login") }));
    const properties = { Status: { status: { name: "Open" } } };
    await call("notion_create_page", { parent_data_source_id: SOURCE, title: "Fix login", title_property: "Task", properties });
    expect(calls[0]!.body).toEqual({
      parent: { type: "data_source_id", data_source_id: SOURCE },
      properties: { Status: { status: { name: "Open" } }, Task: { title: [{ type: "text", text: { content: "Fix login" } }] } }
    });
    await call("notion_create_page", { parent_data_source_id: SOURCE, title: "Second" });
    expect(calls[1]!.body).toEqual({
      parent: { type: "data_source_id", data_source_id: SOURCE }, properties: { Name: { title: [{ type: "text", text: { content: "Second" } }] } }
    });
  });

  it("notion_create_page needs exactly one parent and a title under a page", async () => {
    const { call, calls } = tools({}, () => ({ json: pageRecord() }));
    await expect(call("notion_create_page", { title: "x" })).rejects.toThrow(/parent_page_id or parent_data_source_id/);
    await expect(call("notion_create_page", { title: "x", parent_page_id: PAGE, parent_data_source_id: SOURCE })).rejects.toThrow(/not both/);
    await expect(call("notion_create_page", { parent_page_id: PAGE })).rejects.toThrow(/title/);
    await expect(call("notion_create_page", { parent_page_id: PAGE, title: "x", properties: { Status: {} } })).rejects.toThrow(/properties/);
    expect(calls).toHaveLength(0);
  });

  it("notion_append_blocks patches the block's children, splitting long text into 2,000-character pieces", async () => {
    const { call, calls } = tools({}, () => ({ json: { object: "list", results: [{ object: "block", id: "n1" }, { object: "block", id: "n2" }] } }));
    const long = "a".repeat(2000) + "b".repeat(5);
    const result = await call("notion_append_blocks", { block_id: PAGE, blocks: [
      { type: "heading_1", text: "Summary" }, { type: "paragraph", text: long }
    ] });
    expect(calls).toEqual([expect.objectContaining({ url: `${API}/blocks/${PAGE}/children`, method: "PATCH", body: { children: [
      { object: "block", type: "heading_1", heading_1: { rich_text: [{ type: "text", text: { content: "Summary" } }] } },
      { object: "block", type: "paragraph", paragraph: { rich_text: [
        { type: "text", text: { content: "a".repeat(2000) } }, { type: "text", text: { content: "bbbbb" } }
      ] } }
    ] } })]);
    expect(result).toEqual({ block_id: PAGE, appended: 2, ids: ["n1", "n2"] });
  });

  it("notion_append_blocks refuses unknown block types, empty lists and more than 100 blocks before any request", async () => {
    const { call, calls } = tools();
    await expect(call("notion_append_blocks", { block_id: PAGE, blocks: [] })).rejects.toThrow(/blocks/);
    await expect(call("notion_append_blocks", { block_id: PAGE, blocks: [{ type: "image", text: "x" }] })).rejects.toThrow(/type/);
    await expect(call("notion_append_blocks", { block_id: PAGE, blocks: [{ type: "paragraph" }] })).rejects.toThrow(/text/);
    const many = Array.from({ length: 101 }, () => ({ type: "paragraph", text: "x" }));
    await expect(call("notion_append_blocks", { block_id: PAGE, blocks: many })).rejects.toThrow(/100/);
    expect(calls).toHaveLength(0);
  });

  it("notion_update_page patches the properties and refuses an empty update", async () => {
    const { call, calls } = tools({}, () => ({ json: pageRecord(PAGE, "Launch plan", { last_edited_time: "2026-11-03T00:00:00.000Z" }) }));
    const properties = { Status: { status: { name: "Done" } } };
    const result = await call("notion_update_page", { page_id: PAGE, properties });
    expect(calls).toEqual([expect.objectContaining({ url: `${API}/pages/${PAGE}`, method: "PATCH", body: { properties } })]);
    expect(result).toEqual({ id: PAGE, url: pageRecord().url, last_edited_time: "2026-11-03T00:00:00.000Z" });
    await expect(call("notion_update_page", { page_id: PAGE, properties: {} })).rejects.toThrow(/properties/);
    expect(calls).toHaveLength(1);
  });
});

describe("ids, errors and cancellation", () => {
  it("refuses an id that is not a Notion id before any request", async () => {
    const { call, calls } = tools();
    for (const id of ["../users", "abc", `${PAGE}/children`, "", PAGE + "0"]) {
      await expect(call("notion_get_page", { page_id: id })).rejects.toThrow(/page_id/);
      await expect(call("notion_update_page", { page_id: id, properties: { a: {} } })).rejects.toThrow(/page_id/);
      await expect(call("notion_append_blocks", { block_id: id, blocks: [{ type: "paragraph", text: "x" }] })).rejects.toThrow(/block_id/);
      await expect(call("notion_query_database", { data_source_id: id })).rejects.toThrow(/data_source_id/);
    }
    // 32 hex digits without dashes is also a Notion id.
    const undashed = tools({}, () => ({ json: pageRecord() }));
    await undashed.call("notion_update_page", { page_id: PAGE.replaceAll("-", ""), properties: { a: {} } });
    expect(undashed.calls[0]!.url).toBe(`${API}/pages/${PAGE.replaceAll("-", "")}`);
    expect(calls).toHaveLength(0);
  });

  it("throws NotionApiError with the status and Notion's code, without the message, body or token", async () => {
    const { call } = tools({}, () => ({ status: 404, json: {
      object: "error", status: 404, code: "object_not_found", message: `Could not find page shared with ${TOKEN} secret plans`
    } }));
    const failure = await call("notion_get_page", { page_id: PAGE }).catch((error: unknown) => error) as Error & Record<string, unknown>;
    expect(failure).toBeInstanceOf(connector.NotionApiError as new (...args: never[]) => Error);
    expect(failure).toMatchObject({ name: "NotionApiError", status: 404, code: "object_not_found", tool: "notion_get_page" });
    expect(failure.message).toBe("notion_get_page failed: HTTP 404 object_not_found");
    expect(JSON.stringify(failure) + String(failure) + String(failure.stack)).not.toMatch(/secret plans|test-notion-token/);
  });

  it("leaves out a code that is not a plain Notion code, and copes with a body that is not JSON", async () => {
    const odd = tools({}, () => ({ status: 400, json: { object: "error", code: "bad code <script>" } }));
    await expect(odd.call("notion_search", {})).rejects.toMatchObject({ status: 400, code: undefined, message: "notion_search failed: HTTP 400" });
    const html = tools({}, () => ({ status: 502, text: "<html>gateway</html>" }));
    await expect(html.call("notion_search", {})).rejects.toMatchObject({ status: 502, message: "notion_search failed: HTTP 502" });
    const garbled = tools({}, () => ({ status: 200, text: "not json" }));
    await expect(garbled.call("notion_search", {})).rejects.toThrow(/notion_search: Notion sent a response that is not JSON/);
  });

  it("does not put the token in any result", async () => {
    const { call } = tools({}, (request) => request.url.includes("/children")
      ? { json: { object: "list", results: [], next_cursor: null, has_more: false } }
      : { json: pageRecord() });
    const results = [
      await call("notion_get_page", { page_id: PAGE }),
      await call("notion_update_page", { page_id: PAGE, properties: { a: {} } })
    ];
    expect(JSON.stringify(results)).not.toContain(TOKEN);
  });

  it("stops a request at timeoutMs and when the run's signal aborts", async () => {
    const hanging = (_url: string, init: { signal?: AbortSignal } = {}) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });
    const slow = createNotionTools({ token: TOKEN, fetch: hanging, timeoutMs: 20 }).find((tool) => tool.name === "notion_search")!;
    await expect(Promise.resolve(slow.execute({}, {} as ToolExecutionContext))).rejects.toThrow("notion_search timed out after 20 ms.");

    const controller = new AbortController();
    const waiting = createNotionTools({ token: TOKEN, fetch: hanging }).find((tool) => tool.name === "notion_search")!;
    const pending = Promise.resolve(waiting.execute({}, { signal: controller.signal } as ToolExecutionContext));
    controller.abort();
    await expect(pending).rejects.toThrow("notion_search was cancelled.");

    const spy = vi.fn(hanging);
    const stopped = createNotionTools({ token: TOKEN, fetch: spy }).find((tool) => tool.name === "notion_search")!;
    await expect(Promise.resolve(stopped.execute({}, { signal: AbortSignal.abort() } as ToolExecutionContext))).rejects.toThrow("notion_search was cancelled.");
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("approval through the runtime", () => {
  const agent: AgentSpec = {
    id: "notion-agent", name: "Notion agent", model: "scripted",
    instructions: "Use Notion.", tools: ["notion_search", "notion_create_page"], sandbox: { mode: "none" }
  };

  function runtimeFor(call: { name: string; arguments: JsonObject }, approveTool?: (request: ToolApprovalRequest) => { approved: boolean; reviewerId?: string }) {
    const fake = fakeFetch((request) => request.url.endsWith("/search")
      ? { json: { object: "list", results: [], next_cursor: null, has_more: false } }
      : { json: pageRecord(PAGE, "Notes") });
    const registry = new ToolRegistry();
    for (const tool of createNotionTools({ token: TOKEN, fetch: fake.fetch })) registry.register(tool);
    let turns = 0;
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({
        id: "scripted", supports: ["text"],
        async generate() {
          return ++turns === 1 ? { content: "", toolCalls: [{ id: "call-1", ...call }] } : { content: "Done." };
        }
      }),
      tools: registry, trace, maxTurns: 3,
      ...(approveTool === undefined ? {} : { approveTool })
    });
    return { ...fake, trace, run: () => runtime.run(agent, { input: "Write the notes." }) };
  }

  const create = { name: "notion_create_page", arguments: { parent_page_id: BLOCK, title: "Notes" } };

  it("refuses a write when no approval handler is configured, and sends nothing", async () => {
    const fixture = runtimeFor(create);
    const output = await fixture.run();
    expect(output.toolResults[0]).toMatchObject({
      name: "notion_create_page", ok: false,
      content: { approval: "rejected", reason: "Tool approval is required, but no approval handler is configured." }
    });
    expect(fixture.calls).toHaveLength(0);
    expect(fixture.trace.events.some((event) => event.kind === "tool.started")).toBe(false);
  });

  it("runs a write once approveTool approves it", async () => {
    const approveTool = vi.fn((_request: ToolApprovalRequest) => ({ approved: true, reviewerId: "reviewer-1" }));
    const fixture = runtimeFor(create, approveTool);
    const output = await fixture.run();
    expect(approveTool).toHaveBeenCalledTimes(1);
    expect(approveTool.mock.calls[0]![0]).toMatchObject({ toolName: "notion_create_page", callId: "call-1", risk: "high" });
    expect(output.toolResults[0]).toMatchObject({ name: "notion_create_page", ok: true, content: { id: PAGE, title: "Notes" } });
    expect(fixture.calls.map((item) => [item.method, item.url])).toEqual([["POST", `${API}/pages`]]);
  });

  it("runs a read without asking for approval", async () => {
    const approveTool = vi.fn((_request: ToolApprovalRequest) => ({ approved: false }));
    const fixture = runtimeFor({ name: "notion_search", arguments: { query: "notes" } }, approveTool);
    const output = await fixture.run();
    expect(approveTool).not.toHaveBeenCalled();
    expect(output.toolResults[0]).toMatchObject({ name: "notion_search", ok: true });
    expect(fixture.calls).toHaveLength(1);
  });
});

describe("edge cases", () => {
  it("notion_get_page shows a child page by its title and does not read the child page's content", async () => {
    const { call, calls } = tools({}, (request) => request.url === `${API}/pages/${PAGE}`
      ? { json: pageRecord() }
      : { json: { object: "list", has_more: false, next_cursor: null, results: [
        { object: "block", id: "c1", type: "child_page", has_children: true, child_page: { title: "Secrets" } },
        { object: "block", id: "c2", type: "child_database", has_children: true, child_database: { title: "Tasks" } }
      ] } });
    expect(await call("notion_get_page", { page_id: PAGE })).toMatchObject({ text: "Page: Secrets\nDatabase: Tasks", blocks: 2, truncated: false });
    expect(calls).toHaveLength(2);
  });

  it("notion_get_page stops at an empty page of blocks that still claims more", async () => {
    const { call, calls } = tools({}, (request) => request.url === `${API}/pages/${PAGE}`
      ? { json: pageRecord() }
      : { json: { object: "list", has_more: true, next_cursor: "again", results: [] } });
    expect(await call("notion_get_page", { page_id: PAGE })).toMatchObject({ text: "", blocks: 0, truncated: true });
    expect(calls).toHaveLength(2);
  });

  it("notion_get_page does not cut a character in two at maxTextChars", async () => {
    const { call } = tools({ maxTextChars: 8 }, (request) => request.url === `${API}/pages/${PAGE}`
      ? { json: pageRecord() }
      : { json: { object: "list", has_more: false, next_cursor: null, results: [
        { object: "block", id: "p1", type: "paragraph", has_children: false, paragraph: { rich_text: [text("xxxxxxx\u{1F600}")] } }
      ] } });
    expect(await call("notion_get_page", { page_id: PAGE })).toMatchObject({ text: "xxxxxxx", truncated: true });
  });

  it("refuses text that needs more than 100 rich text pieces, and keeps characters whole across pieces", async () => {
    const { call, calls } = tools({}, () => ({ json: { object: "list", results: [{ object: "block", id: "n1" }] } }));
    const tooLong = "a".repeat(1999) + "\u{1F600}".repeat(99_000) + "a";
    await expect(call("notion_append_blocks", { block_id: PAGE, blocks: [{ type: "paragraph", text: tooLong }] })).rejects.toThrow(/100 pieces/);
    expect(calls).toHaveLength(0);
    await call("notion_append_blocks", { block_id: PAGE, blocks: [{ type: "paragraph", text: "a".repeat(1999) + "\u{1F600}" }] });
    const pieces = (calls[0]!.body as { children: { paragraph: { rich_text: { text: { content: string } }[] } }[] }).children[0]!.paragraph.rich_text;
    expect(pieces.map((piece) => piece.text.content)).toEqual(["a".repeat(1999), "\u{1F600}"]);
  });

  it("bounds a getToken that does not answer by timeoutMs and by the run's signal", async () => {
    const hanging = () => new Promise<string>(() => {});
    const fake = fakeFetch(() => ({ json: {} }));
    const slow = createNotionTools({ getToken: hanging, fetch: fake.fetch, timeoutMs: 20 }).find((tool) => tool.name === "notion_search")!;
    await expect(Promise.resolve(slow.execute({}, {} as ToolExecutionContext))).rejects.toThrow("notion_search timed out after 20 ms.");
    const controller = new AbortController();
    const waiting = createNotionTools({ getToken: hanging, fetch: fake.fetch }).find((tool) => tool.name === "notion_search")!;
    const pending = Promise.resolve(waiting.execute({}, { signal: controller.signal } as ToolExecutionContext));
    controller.abort();
    await expect(pending).rejects.toThrow("notion_search was cancelled.");
    expect(fake.calls).toHaveLength(0);
  });
});

describe("repairs", () => {
  const neverAnswers = () => new Promise<unknown>(() => {});
  const stuckBody = (status: number) => async () => ({ ok: status < 300, status, json: neverAnswers });

  it("bounds a response body that never arrives by timeoutMs, on success and on error", async () => {
    for (const status of [200, 500]) {
      const tool = createNotionTools({ token: TOKEN, fetch: stuckBody(status), timeoutMs: 20 }).find((item) => item.name === "notion_search")!;
      await expect(Promise.resolve(tool.execute({}, {} as ToolExecutionContext))).rejects.toThrow("notion_search timed out after 20 ms.");
    }
  });

  it("stops waiting for a response body when the run's signal aborts, on success and on error", async () => {
    for (const status of [200, 500]) {
      const controller = new AbortController();
      const tool = createNotionTools({ token: TOKEN, fetch: stuckBody(status) }).find((item) => item.name === "notion_search")!;
      const pending = Promise.resolve(tool.execute({}, { signal: controller.signal } as ToolExecutionContext));
      setTimeout(() => controller.abort(), 10);
      await expect(pending).rejects.toThrow("notion_search was cancelled.");
    }
  });

  it("notion_get_page says it stopped when Notion claims more blocks but sends no cursor", async () => {
    const { call, calls } = tools({}, (request) => request.url === `${API}/pages/${PAGE}`
      ? { json: pageRecord() }
      : { json: { object: "list", has_more: true, next_cursor: null, results: [
        { object: "block", id: "p1", type: "paragraph", has_children: false, paragraph: { rich_text: [text("Only")] } }
      ] } });
    expect(await call("notion_get_page", { page_id: PAGE })).toMatchObject({ text: "Only", blocks: 1, truncated: true });
    expect(calls).toHaveLength(2);
  });
});
