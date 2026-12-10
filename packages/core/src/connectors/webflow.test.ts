import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as WebflowModule from "./webflow.js";
import type { WebflowFetch, WebflowToolName, WebflowToolsOptions } from "./webflow.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let webflow: typeof WebflowModule;
beforeEach(async () => {
  webflow ??= await import("./webflow.js");
});

const TOKEN = "fixture-webflow-token";
const API = "https://api.webflow.com/v2";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: JsonObject | undefined;
  readonly redirect: string;
  readonly signal: AbortSignal;
}

function fakeFetch(reply: (request: Recorded) => { status?: number; json?: unknown; text?: string } = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: WebflowFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : (JSON.parse(init.body) as JsonObject),
      redirect: init.redirect,
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<WebflowToolsOptions> & { fetch: WebflowFetch }): Map<string, ToolDefinition> {
  return new Map(webflow.createWebflowTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: WebflowToolName, input: JsonObject, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context)) as Promise<JsonObject>;
}

const READ_TOOLS = ["webflow_list_sites", "webflow_list_collections", "webflow_list_items", "webflow_get_item"];
const WRITE_TOOLS = ["webflow_create_item", "webflow_update_item", "webflow_publish_items"];

describe("createWebflowTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()]).toEqual([...READ_TOOLS, ...WRITE_TOOLS, "webflow_delete_item"]);
    expect([...tools({ fetch, allowDelete: false }).keys()]).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    expect([...tools({ fetch, readOnly: true }).keys()]).toEqual(READ_TOOLS);
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()]).toEqual(READ_TOOLS);
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => webflow.createWebflowTools({} as WebflowToolsOptions)).toThrow(TypeError);
    expect(() => webflow.createWebflowTools({ token: TOKEN, getToken: () => TOKEN })).toThrow(TypeError);
    expect(() => webflow.createWebflowTools({ token: "has a space" })).toThrow(TypeError);
    expect(() => webflow.createWebflowTools({ token: "" })).toThrow(TypeError);
    expect(() => webflow.createWebflowTools({ getToken: "nope" as unknown as () => string })).toThrow(TypeError);
    try {
      webflow.createWebflowTools({ token: `${TOKEN} bad`, getToken: () => TOKEN });
    } catch (error) {
      expect(String((error as Error).message)).not.toContain(TOKEN);
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    for (const bad of ["false", 0, 1, null, "true"]) {
      expect(() => webflow.createWebflowTools({ token: TOKEN, readOnly: bad as unknown as boolean })).toThrow(TypeError);
      expect(() => webflow.createWebflowTools({ token: TOKEN, allowDelete: bad as unknown as boolean })).toThrow(TypeError);
    }
    for (const bad of [0, -1, 1.5, 2_147_483_648, Number.NaN, Infinity, "30", null]) {
      expect(() => webflow.createWebflowTools({ token: TOKEN, timeoutMs: bad as unknown as number })).toThrow(TypeError);
    }
    expect(() => webflow.createWebflowTools({ token: TOKEN, timeoutMs: 2_147_483_647 })).not.toThrow();
    expect(() => webflow.createWebflowTools({ token: TOKEN, timeoutMs: 1 })).not.toThrow();
    expect(() => webflow.createWebflowTools({ token: TOKEN, maxResults: webflow.WEBFLOW_MAX_RESULTS + 1 })).toThrow(TypeError);
    expect(() => webflow.createWebflowTools({ token: TOKEN, maxResults: 0 })).toThrow(TypeError);
    expect(webflow.WEBFLOW_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(map.get(name)!.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(map.get(name)!.annotations?.destructive).not.toBe(true);
    }
    for (const name of [...WRITE_TOOLS, "webflow_delete_item"]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(["high", "critical"]).toContain(annotations.risk);
      expect(annotations.approval?.mode).not.toBe("never");
      expect(annotations.auth?.length).toBeGreaterThan(0);
    }
    expect(map.get("webflow_delete_item")!.annotations!.risk).toBe("critical");
  });
});

describe("requests", () => {
  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { sites: [{ id: "1001", displayName: "Docs" }] } }));
    const result = await run(tools({ fetch }), "webflow_list_sites", {});
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.href.startsWith(`${API}/sites`)).toBe(true);
    expect(requests[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(requests[0]!.redirect).toBe("manual");
    expect(requests[0]!.url.href).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(Object.entries(requests[0]!.headers).filter(([, v]) => v.includes(TOKEN))).toEqual([["Authorization", `Bearer ${TOKEN}`]]);
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const total = 7;
    const { fetch, requests } = fakeFetch((request) => {
      const offset = Number(request.url.searchParams.get("offset") ?? "0");
      const limit = Number(request.url.searchParams.get("limit") ?? "2");
      const items = [];
      for (let i = offset; i < Math.min(offset + limit, total); i += 1) items.push({ id: `item-${i}`, isDraft: false, fieldData: { name: `n${i}` } });
      return { json: { items, pagination: { limit, offset, total } } };
    });
    const all = await run(tools({ fetch, maxResults: 3, maxPages: 10 }), "webflow_list_items", { collectionId: "2002" });
    expect((all.items as JsonObject[]).map((i) => i.id)).toEqual(["item-0", "item-1", "item-2"]);
    expect(all).toMatchObject({ truncated: true, total, nextOffset: 3 });
    const pagedRequests = requests.length;
    const limited = await run(tools({ fetch, maxResults: 2, maxPages: 2 }), "webflow_list_items", { collectionId: "2002" });
    expect(limited).toMatchObject({ truncated: true });
    expect(requests.length - pagedRequests).toBeLessThanOrEqual(2);
    const wide = await run(tools({ fetch, maxResults: 100, maxPages: 1 }), "webflow_list_items", { collectionId: "2002" });
    expect((wide.items as JsonObject[]).length).toBe(total);
    expect(wide.truncated).toBe(false);
  });

  it("refuses a next page link on another origin", async () => {
    const { fetch, requests } = fakeFetch(() => ({
      json: { items: [{ id: "i1" }], pagination: { total: 5, next: "https://evil.example/v2/collections/2002/items?offset=1" } }
    }));
    await expect(run(tools({ fetch }), "webflow_list_items", { collectionId: "2002" })).rejects.toMatchObject({ code: "invalid_response" });
    expect(requests).toHaveLength(1);
    expect(requests.every((r) => r.url.host === "api.webflow.com")).toBe(true);
  });

  it("read tools project compact JSON", async () => {
    const { fetch } = fakeFetch((request) => {
      const path = request.url.pathname;
      if (path === "/v2/sites") return { json: { sites: [{ id: "1001", displayName: "Docs", shortName: "docs", workspaceId: "w9", previewUrl: "https://x", customDomains: [{ id: "d" }] }] } };
      if (path === "/v2/sites/1001/collections") return { json: { collections: [{ id: "2002", displayName: "Posts", slug: "posts", fields: [{ id: "f" }], lastUpdated: "2025-01-01T00:00:00Z" }] } };
      if (path === "/v2/collections/2002/items/3003") return { json: { id: "3003", isDraft: true, isArchived: false, cmsLocaleId: "loc", fieldData: { name: "Hello", tags: ["a", "b"], nested: { deep: 1 } } } };
      return { json: { items: [{ id: "3003", isDraft: false, fieldData: { name: "Hello" }, createdOn: "x" }], pagination: { total: 1 } } };
    });
    const map = tools({ fetch });
    expect(await run(map, "webflow_list_sites", {})).toEqual({ items: [{ id: "1001", displayName: "Docs", shortName: "docs" }], truncated: false });
    expect(await run(map, "webflow_list_collections", { siteId: "1001" })).toEqual({
      items: [{ id: "2002", displayName: "Posts", slug: "posts", lastUpdated: "2025-01-01T00:00:00Z" }], truncated: false
    });
    expect(await run(map, "webflow_get_item", { collectionId: "2002", itemId: "3003" })).toEqual({
      id: "3003", isDraft: true, isArchived: false, fieldData: { name: "Hello", tags: ["a", "b"] }
    });
    expect(await run(map, "webflow_list_items", { collectionId: "2002" })).toEqual({
      items: [{ id: "3003", isDraft: false, fieldData: { name: "Hello" } }], truncated: false, total: 1
    });
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => request.url.pathname.endsWith("/publish")
      ? { json: { publishedItemIds: ["3003"] } }
      : request.method === "DELETE" ? { status: 204, text: "" } : { json: { id: "3003", isDraft: true } });
    const map = tools({ fetch });
    await run(map, "webflow_create_item", { collectionId: "2002", fieldData: { name: "Hi", slug: "hi" } });
    await run(map, "webflow_update_item", { collectionId: "2002", itemId: "3003", fieldData: { name: "Yo" } });
    const published = await run(map, "webflow_publish_items", { collectionId: "2002", itemIds: ["3003"] });
    const deleted = await run(map, "webflow_delete_item", { collectionId: "2002", itemId: "3003" });
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([
      "POST /v2/collections/2002/items",
      "PATCH /v2/collections/2002/items/3003",
      "POST /v2/collections/2002/items/publish",
      "DELETE /v2/collections/2002/items/3003"
    ]);
    expect(requests[0]!.body).toEqual({ isDraft: true, fieldData: { name: "Hi", slug: "hi" } });
    expect(requests[1]!.body).toEqual({ fieldData: { name: "Yo" } });
    expect(requests[2]!.body).toEqual({ itemIds: ["3003"] });
    expect(requests[3]!.body).toBeUndefined();
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(published).toEqual({ publishedItemIds: ["3003"] });
    expect(deleted).toMatchObject({ deleted: true, itemId: "3003" });
  });

  it("refuses an id or name that could change the request path, without calling Webflow", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const bad = ["../sites", "a/b", "a?x=1", "a#b", "", " ", "a%2fb", "x".repeat(65), "a\u0000b"];
    for (const id of bad) {
      await expect(run(map, "webflow_get_item", { collectionId: id, itemId: "3003" })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "webflow_get_item", { collectionId: "2002", itemId: id })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "webflow_list_collections", { siteId: id })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "webflow_publish_items", { collectionId: "2002", itemIds: [id] })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "webflow_create_item", { collectionId: "2002", fieldData: [] as unknown as JsonObject })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "webflow_create_item", { collectionId: "2002", fieldData: { a: "x".repeat(20_001) } })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "webflow_publish_items", { collectionId: "2002", itemIds: [] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "webflow_create_item", { collectionId: "2002", fieldData: { a: 1 }, isDraft: "no" as unknown as boolean })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const cases: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json: { code: "validation_error", message: `secret detail ${TOKEN} body-text`, details: [{ param: "x" }] } }));
      const error = await run(tools({ fetch }), "webflow_get_item", { collectionId: "2002", itemId: "3003" }).catch((e: unknown) => e) as InstanceType<typeof webflow.WebflowToolError>;
      expect(error).toBeInstanceOf(webflow.WebflowToolError);
      expect(error).toMatchObject({ code, status, webflowCode: "validation_error" });
      expect(error.message).toContain(String(status));
      expect(error.message).not.toContain("secret detail");
      expect(error.message).not.toContain("body-text");
      expect(error.message).not.toContain(TOKEN);
      expect(error.message).not.toContain("3003");
    }
    const { fetch: odd } = fakeFetch(() => ({ status: 400, json: { code: "Bad Code <script>" } }));
    expect(await run(tools({ fetch: odd }), "webflow_list_sites", {}).catch((e: unknown) => e)).toMatchObject({ code: "http_error", webflowCode: undefined });
    const { fetch: garbled } = fakeFetch(() => ({ text: "not json" }));
    await expect(run(tools({ fetch: garbled }), "webflow_list_sites", {})).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { sites: [] } }));
    let n = 0;
    const getToken = vi.fn(() => `fixture-token-${(n += 1)}`);
    const map = new Map(webflow.createWebflowTools({ getToken, fetch }).map((t) => [t.name, t]));
    await run(map, "webflow_list_sites", {});
    await run(map, "webflow_list_sites", {});
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);
    const failing = new Map(webflow.createWebflowTools({ getToken: () => Promise.reject(new Error(`vault says ${TOKEN}`)), fetch }).map((t) => [t.name, t]));
    const error = await run(failing, "webflow_list_sites", {}).catch((e: unknown) => e) as Error;
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(error.message).not.toContain("vault");
    expect(error.message).not.toContain(TOKEN);
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { items: [], pagination: { total: 0 } } }));
    expect(() => webflow.createWebflowTools(Object.create({ token: TOKEN, fetch }) as WebflowToolsOptions)).toThrow(TypeError);
    const inherited = Object.create({ readOnly: true, allowDelete: false, timeoutMs: -5 }) as object;
    Object.assign(inherited, { token: TOKEN, fetch });
    const map = new Map(webflow.createWebflowTools(inherited as WebflowToolsOptions).map((t) => [t.name, t]));
    expect(map.has("webflow_create_item")).toBe(true);
    expect(map.has("webflow_delete_item")).toBe(true);
    const base = { collectionId: "2002" };
    await expect(run(map, "webflow_list_items", Object.create(base) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    const input = Object.assign(Object.create({ offset: 40 }) as object, { collectionId: "2002" }) as JsonObject;
    await run(map, "webflow_list_items", input);
    expect(requests[0]!.url.searchParams.get("offset")).toBe("0");
    const fieldData = Object.assign(Object.create({ evil: "yes" }) as object, { name: "Hi" }) as JsonObject;
    const writeFetch = fakeFetch(() => ({ json: { id: "1" } }));
    await run(tools({ fetch: writeFetch.fetch }), "webflow_create_item", { collectionId: "2002", fieldData });
    expect(writeFetch.requests[0]!.body).toEqual({ isDraft: true, fieldData: { name: "Hi" } });
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "webflow_list_sites", {}, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    const controller = new AbortController();
    const hanging: WebflowFetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: hanging }), "webflow_list_sites", {}, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
  });

  it("create_item defaults to a draft and publish_items is risk critical", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: "3003", isDraft: true } }));
    const map = tools({ fetch });
    await run(map, "webflow_create_item", { collectionId: "2002", fieldData: { name: "A" } });
    await run(map, "webflow_create_item", { collectionId: "2002", fieldData: { name: "B" }, isDraft: false });
    expect(requests.map((r) => r.body?.isDraft)).toEqual([true, false]);
    expect(map.get("webflow_publish_items")!.annotations!.risk).toBe("critical");
    expect(map.get("webflow_create_item")!.annotations!.risk).toBe("high");
  });

  it("publish_items reports only the ids Webflow confirms, counts per-item errors, and refuses an answer without publishedItemIds", async () => {
    const input = { collectionId: "2002", itemIds: ["3003", "3004"] };
    const { fetch: unconfirmed } = fakeFetch(() => ({ status: 202, json: { errors: [] } }));
    await expect(run(tools({ fetch: unconfirmed }), "webflow_publish_items", input)).rejects.toMatchObject({ code: "invalid_response" });
    const { fetch: partial } = fakeFetch(() => ({ status: 202, json: { publishedItemIds: ["3003"], errors: [{ itemId: "3004", message: "secret detail" }] } }));
    const result = await run(tools({ fetch: partial }), "webflow_publish_items", input);
    expect(result).toEqual({ publishedItemIds: ["3003"], failedCount: 1 });
    const { fetch: clean } = fakeFetch(() => ({ status: 202, json: { publishedItemIds: ["3003", "3004"], errors: [] } }));
    expect(await run(tools({ fetch: clean }), "webflow_publish_items", input)).toEqual({ publishedItemIds: ["3003", "3004"] });
  });
});

describe("in a run", () => {
  function createModel() {
    return scriptedModel({ id: "webflow-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "webflow_publish_items", arguments: { collectionId: "2002", itemIds: ["3003"] } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Webflow is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { publishedItemIds: ["3003"] } }));
    const model = createModel();
    const output = await runAgent({ name: "Editor", model: model.id, tools: webflow.createWebflowTools({ token: TOKEN, fetch }) }, "Publish item 3003.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "webflow_publish_items", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);

    const approvedModel = createModel();
    const approve = vi.fn(() => ({ approved: true }));
    const approved = await runAgent({ name: "Editor", model: approvedModel.id, tools: webflow.createWebflowTools({ token: TOKEN, fetch }) }, "Publish item 3003.", {
      providers: [approvedModel], autoTracing: false, approveTool: approve
    });
    expect(approve.mock.calls[0]![0]).toMatchObject({ toolName: "webflow_publish_items", risk: "critical" });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { publishedItemIds: ["3003"] } });
    expect(requests).toHaveLength(1);
  });
});
