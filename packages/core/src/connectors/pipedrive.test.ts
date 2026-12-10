import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as PipedriveModule from "./pipedrive.js";
import type { PipedriveFetch, PipedriveToolName, PipedriveToolsOptions } from "./pipedrive.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let pipedrive: typeof PipedriveModule;
beforeEach(async () => {
  pipedrive ??= await import("./pipedrive.js");
});
afterEach(() => { vi.useRealTimers(); });

const TOKEN = "fixture-pipedrive-token";
const DOMAIN = "fixture-co";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal: AbortSignal;
}

type Reply = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> };

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: { success: true, data: {} } })) {
  const requests: Recorded[] = [];
  const fetch: PipedriveFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
    const headers = answer.headers ?? {};
    return { status, ok: status >= 200 && status < 300, text: async () => text, headers: { get: (name: string) => headers[name.toLowerCase()] ?? null } };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<PipedriveToolsOptions> & { fetch: PipedriveFetch }): Map<string, ToolDefinition> {
  return new Map(pipedrive.createPipedriveTools({ token: TOKEN, companyDomain: DOMAIN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: PipedriveToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

async function failure(work: Promise<unknown> | (() => unknown)) {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    return error as InstanceType<typeof PipedriveModule.PipedriveToolError>;
  }
  throw new Error("expected a failure");
}

const READ_TOOLS: PipedriveToolName[] = [
  "pipedrive_search", "pipedrive_get_deal", "pipedrive_get_person", "pipedrive_get_organization", "pipedrive_list_activities", "pipedrive_list_deal_fields"
];
const WRITE_TOOLS: PipedriveToolName[] = [
  "pipedrive_create_deal", "pipedrive_update_deal", "pipedrive_create_person", "pipedrive_add_note", "pipedrive_create_activity"
];

const DEAL = { id: 7, title: "Big deal", value: 1200, currency: "USD", status: "open", stage_id: 3, person_id: 5, org_id: 9, secret_field: "dropped" };

describe("createPipedriveTools", () => {
  it("returns the read tools and the write tools, delete unless allowDelete is false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    const names = (options: Partial<PipedriveToolsOptions> = {}) => pipedrive.createPipedriveTools({ token: TOKEN, companyDomain: DOMAIN, fetch, ...options }).map((tool) => tool.name);
    expect(names({ allowDelete: false })).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    expect(names({ allowDelete: true })).toEqual([...READ_TOOLS, ...WRITE_TOOLS, "pipedrive_delete_deal"]);
    expect(names({ readOnly: true, allowDelete: true })).toEqual(READ_TOOLS);
  });

  it("returns pipedrive_delete_deal by default, behind approval, and drops it only with allowDelete false", () => {
    const { fetch } = fakeFetch();
    const all = pipedrive.createPipedriveTools({ token: TOKEN, companyDomain: DOMAIN, fetch });
    expect(all.map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS, "pipedrive_delete_deal"]);
    expect(all.find((tool) => tool.name === "pipedrive_delete_deal")!.annotations).toMatchObject({ destructive: true, risk: "critical" });
    expect(pipedrive.createPipedriveTools({ token: TOKEN, companyDomain: DOMAIN, fetch, allowDelete: false }).map((tool) => tool.name)).not.toContain("pipedrive_delete_deal");
    expect(pipedrive.createPipedriveTools({ token: TOKEN, companyDomain: DOMAIN, fetch, readOnly: false }).map((tool) => tool.name)).toContain("pipedrive_delete_deal");
  });

  it("refuses a readOnly or allowDelete that is not true or false, without echoing the value", async () => {
    const { fetch } = fakeFetch();
    for (const key of ["readOnly", "allowDelete"] as const) {
      for (const value of ["true", "false", 1, 0, null, "fixture-flag-value"]) {
        const error = await failure(() => pipedrive.createPipedriveTools({ token: TOKEN, companyDomain: DOMAIN, fetch, [key]: value } as unknown as PipedriveToolsOptions));
        expect(error).toBeInstanceOf(TypeError);
        expect(error.message).toBe(`createPipedriveTools: ${key} must be true or false.`);
        expect(error.message).not.toContain("fixture-flag-value");
      }
    }
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", async () => {
    const { fetch } = fakeFetch();
    expect(() => pipedrive.createPipedriveTools({ companyDomain: DOMAIN, fetch })).toThrow(TypeError);
    expect(() => pipedrive.createPipedriveTools({ companyDomain: DOMAIN, token: TOKEN, getToken: () => TOKEN, fetch })).toThrow(TypeError);
    const bad = "bad token with spaces";
    const error = await failure(() => pipedrive.createPipedriveTools({ companyDomain: DOMAIN, token: bad, fetch }));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).not.toContain(bad);
    for (const baseUrl of ["http://evil.example.com", "https://x.pipedrive.com/api/v2", "https://user:pw@x.pipedrive.com", "https://x.pipedrive.com?q=1", "ftp://127.0.0.1"]) {
      const thrown = await failure(() => pipedrive.createPipedriveTools({ token: TOKEN, companyDomain: DOMAIN, fetch, baseUrl }));
      expect(thrown).toBeInstanceOf(TypeError);
      expect(thrown.message).not.toContain("pw");
    }
    expect(() => pipedrive.createPipedriveTools({ token: TOKEN, companyDomain: DOMAIN, fetch, baseUrl: "http://127.0.0.1:8080" })).not.toThrow();
    expect(() => pipedrive.createPipedriveTools({ token: TOKEN, companyDomain: DOMAIN, fetch, maxResults: 0 })).toThrow(TypeError);
    expect(() => pipedrive.createPipedriveTools({ token: TOKEN, companyDomain: DOMAIN, fetch, maxResults: pipedrive.PIPEDRIVE_MAX_RESULTS + 1 })).toThrow(TypeError);
    expect(() => pipedrive.createPipedriveTools({ token: TOKEN, companyDomain: DOMAIN, fetch, timeoutMs: 0 })).toThrow(TypeError);
    expect(() => pipedrive.createPipedriveTools({ token: TOKEN, companyDomain: DOMAIN, fetch, authType: "basic" as "bearer" })).toThrow(TypeError);
  });

  it("sends the token only in the documented header to the Pipedrive API", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { success: true, data: [] } }));
    await run(tools({ fetch, authType: "bearer" }), "pipedrive_list_deal_fields");
    expect(requests[0]!.url.origin).toBe(`https://${DOMAIN}.pipedrive.com`);
    expect(requests[0]!.url.pathname).toBe("/api/v2/dealFields");
    expect(requests[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(requests[0]!.headers["x-api-token"]).toBeUndefined();
    expect(requests[0]!.url.href).not.toContain(TOKEN);
    expect(pipedrive.PIPEDRIVE_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("sends the API token only in the x-api-token header and never in the URL", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "GET" ? { json: { success: true, data: DEAL } } : { json: { success: true, data: DEAL } });
    const map = tools({ fetch, allowDelete: true });
    await run(map, "pipedrive_get_deal", { id: 7 });
    await run(map, "pipedrive_create_deal", { title: "Big deal" });
    await run(map, "pipedrive_delete_deal", { id: 7 });
    expect(requests).toHaveLength(3);
    for (const request of requests) {
      expect(request.headers["x-api-token"]).toBe(TOKEN);
      expect(request.headers.Authorization).toBeUndefined();
      expect(request.url.href).not.toContain(TOKEN);
      expect(request.url.searchParams.has("api_token")).toBe(false);
      expect(JSON.stringify(request.body ?? {})).not.toContain(TOKEN);
    }
  });

  it("sends reads and writes the way the API documents", async () => {
    const { fetch, requests } = fakeFetch((request) => request.url.pathname === "/api/v2/itemSearch"
      ? { json: { success: true, data: { items: [{ result_score: 0.9, item: { id: 7, type: "deal", title: "Big deal", extra: "x" } }] } } }
      : request.url.pathname === "/api/v2/activities" && request.method === "GET" ? { json: { success: true, data: [] } }
        : { json: { success: true, data: DEAL } });
    const map = tools({ fetch, allowDelete: true });
    const found = await run(map, "pipedrive_search", { term: "big", itemTypes: ["deal", "person"], limit: 5 });
    expect(requests[0]!.url.searchParams.get("term")).toBe("big");
    expect(requests[0]!.url.searchParams.get("item_types")).toBe("deal,person");
    expect(requests[0]!.url.searchParams.get("limit")).toBe("5");
    expect(found).toEqual({ items: [{ score: 0.9, id: 7, type: "deal", title: "Big deal" }], truncated: false });
    await run(map, "pipedrive_list_activities", { dealId: 7, done: false });
    expect(requests[1]!.url.pathname).toBe("/api/v2/activities");
    expect(requests[1]!.url.searchParams.get("deal_id")).toBe("7");
    expect(requests[1]!.url.searchParams.get("done")).toBe("false");
    await run(map, "pipedrive_create_deal", { title: "New", value: 50, currency: "usd", personId: 5 });
    expect(requests[2]).toMatchObject({ method: "POST", body: { title: "New", value: 50, currency: "USD", person_id: 5 } });
    expect(requests[2]!.url.pathname).toBe("/api/v2/deals");
    await run(map, "pipedrive_update_deal", { id: 7, status: "won" });
    expect(requests[3]).toMatchObject({ method: "PATCH", body: { status: "won" } });
    expect(requests[3]!.url.pathname).toBe("/api/v2/deals/7");
    await run(map, "pipedrive_create_person", { name: "Ada", email: "ada@example.com" });
    expect(requests[4]).toMatchObject({ method: "POST", body: { name: "Ada", emails: [{ value: "ada@example.com", primary: true }] } });
    await run(map, "pipedrive_add_note", { content: "Called", dealId: 7 });
    expect(requests[5]).toMatchObject({ method: "POST", body: { content: "Called", deal_id: 7 } });
    expect(requests[5]!.url.pathname).toBe("/api/v1/notes");
    await run(map, "pipedrive_create_activity", { subject: "Follow up", type: "call", dueDate: "2025-01-31", dealId: 7 });
    expect(requests[6]).toMatchObject({ method: "POST", body: { subject: "Follow up", type: "call", due_date: "2025-01-31", deal_id: 7 } });
    await run(map, "pipedrive_delete_deal", { id: 7 });
    expect(requests[7]).toMatchObject({ method: "DELETE" });
    expect(requests[7]!.url.pathname).toBe("/api/v2/deals/7");
  });

  it("returns whitelisted projections", async () => {
    const { fetch } = fakeFetch((request) => request.url.pathname.endsWith("/persons/5")
      ? { json: { success: true, data: { id: 5, name: "Ada", emails: [{ value: "ada@example.com", primary: true, label: "work" }], phones: [{ value: "123" }], org_id: 9, private: "x" } } }
      : request.url.pathname.endsWith("/dealFields")
        ? { json: { success: true, data: [{ field_name: "Region", field_code: "abc123", field_type: "varchar", options: [], junk: 1 }] } }
        : { json: { success: true, data: DEAL } });
    const map = tools({ fetch });
    expect(await run(map, "pipedrive_get_deal", { id: 7 })).toEqual({ id: 7, title: "Big deal", value: 1200, currency: "USD", status: "open", stage_id: 3, person_id: 5, org_id: 9 });
    expect(await run(map, "pipedrive_get_person", { id: 5 })).toEqual({ id: 5, name: "Ada", org_id: 9, emails: ["ada@example.com"], phones: ["123"] });
    expect(await run(map, "pipedrive_list_deal_fields")).toEqual({ fields: [{ field_name: "Region", field_code: "abc123", field_type: "varchar" }], truncated: false });
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const all = pipedrive.createPipedriveTools({ token: TOKEN, companyDomain: DOMAIN, fetch, allowDelete: true });
    for (const tool of all) {
      if (READ_TOOLS.includes(tool.name as PipedriveToolName)) {
        expect(tool.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      } else {
        expect(tool.annotations).toMatchObject({ destructive: true, openWorld: true });
        expect(["high", "critical"]).toContain(tool.annotations?.risk);
        expect(tool.annotations?.readOnly).not.toBe(true);
        expect(tool.annotations?.approval?.mode).not.toBe("never");
      }
      expect(tool.annotations?.auth?.[0]).toMatchObject({ type: "http", name: "pipedrive" });
    }
    expect(all.find((tool) => tool.name === "pipedrive_delete_deal")!.annotations?.risk).toBe("critical");
  });

  it("follows the vendor cursor up to maxPages and maxResults and marks truncated", async () => {
    const item = (id: number) => ({ id, subject: `s${id}`, type: "call", done: false });
    const pages = fakeFetch((_request, index) => ({ json: { success: true, data: [item(index * 2 + 1), item(index * 2 + 2)], additional_data: { next_cursor: `cursor${index}` } } }));
    const capped = await run(tools({ fetch: pages.fetch, maxPages: 2 }), "pipedrive_list_activities", {});
    expect(pages.requests).toHaveLength(2);
    expect(pages.requests[1]!.url.searchParams.get("cursor")).toBe("cursor0");
    expect(capped).toMatchObject({ truncated: true, nextCursor: "cursor1" });
    expect((capped as { activities: unknown[] }).activities).toHaveLength(4);

    const limited = fakeFetch((_request, index) => ({ json: { success: true, data: [item(index * 2 + 1), item(index * 2 + 2)], additional_data: { next_cursor: `cursor${index}` } } }));
    const result = await run(tools({ fetch: limited.fetch, maxResults: 3 }), "pipedrive_list_activities", {});
    expect((result as { activities: unknown[] }).activities).toHaveLength(3);
    expect(result).toMatchObject({ truncated: true });
    expect(limited.requests.length).toBeLessThanOrEqual(3);

    const done = fakeFetch((_request, index) => index === 0
      ? { json: { success: true, data: [item(1)], additional_data: { next_cursor: "c0" } } }
      : { json: { success: true, data: [item(2)], additional_data: {} } });
    const complete = await run(tools({ fetch: done.fetch }), "pipedrive_list_activities", {});
    expect(done.requests).toHaveLength(2);
    expect(complete).toMatchObject({ truncated: false });

    const hostile = fakeFetch(() => ({ json: { success: true, data: [], additional_data: { next_cursor: "https://evil.example.com/x?y=1" } } }));
    const error = await failure(run(tools({ fetch: hostile.fetch }), "pipedrive_list_activities", {}));
    expect(error.code).toBe("invalid_response");
    expect(hostile.requests).toHaveLength(1);
  });

  it("refuses an id or name that could change the request path, without calling the API", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch, allowDelete: true });
    const badIds: unknown[] = ["7", "7/../1", -1, 0, 1.5, 2 ** 31, Number.NaN, null, "", {}, [7]];
    for (const id of badIds) {
      for (const name of ["pipedrive_get_deal", "pipedrive_get_person", "pipedrive_get_organization", "pipedrive_delete_deal"] as const) {
        expect((await failure(run(map, name, { id: id as number }))).code).toBe("invalid_input");
      }
      expect((await failure(run(map, "pipedrive_update_deal", { id: id as number, status: "won" }))).code).toBe("invalid_input");
    }
    expect((await failure(run(map, "pipedrive_search", { term: "a" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "pipedrive_search", { term: "x".repeat(101) }))).code).toBe("invalid_input");
    expect((await failure(run(map, "pipedrive_search", { term: "ok", itemTypes: ["deal,person"] }))).code).toBe("invalid_input");
    expect((await failure(run(map, "pipedrive_list_activities", { dealId: "7&x=1" as unknown as number }))).code).toBe("invalid_input");
    expect((await failure(run(map, "pipedrive_create_activity", { subject: "s", type: "call/../x" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "pipedrive_create_activity", { subject: "s", type: "call", dueDate: "tomorrow" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "pipedrive_add_note", { content: "x" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "pipedrive_add_note", { content: "x", dealId: 1, personId: 2 }))).code).toBe("invalid_input");
    expect((await failure(run(map, "pipedrive_update_deal", { id: 7 }))).code).toBe("invalid_input");
    expect((await failure(run(map, "pipedrive_update_deal", { id: 7, status: "deleted" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "pipedrive_create_deal", { title: "" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "pipedrive_create_deal", { title: "t", currency: "dollars" }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  it("refuses a companyDomain that is not a single host label", () => {
    const { fetch } = fakeFetch();
    for (const companyDomain of ["", "a.b", "a/b", "a b", "-a", "a-", "A_B", "x".repeat(64), "a@b", "evil.com#", "a:80"]) {
      expect(() => pipedrive.createPipedriveTools({ token: TOKEN, companyDomain, fetch })).toThrow(TypeError);
    }
    expect(() => pipedrive.createPipedriveTools({ token: TOKEN, fetch })).toThrow(TypeError);
    expect(() => pipedrive.createPipedriveTools({ token: TOKEN, companyDomain: "a", fetch })).not.toThrow();
    expect(() => pipedrive.createPipedriveTools({ token: TOKEN, companyDomain: "x".repeat(63), fetch })).not.toThrow();
  });

  it("errors carry status and code only, never the message, body or token", async () => {
    const secret = "secret-message-about-deal-Big";
    const cases: Array<[number, unknown, string, string | undefined]> = [
      [401, { success: false, error: "Unauthorized", error_info: secret }, "unauthorized", "Unauthorized"],
      [403, { success: false, error: "Forbidden", error_info: secret }, "forbidden", "Forbidden"],
      [404, { success: false, error: "NotFound", error_info: secret }, "not_found", "NotFound"],
      [409, { success: false, error: "Conflict" }, "conflict", "Conflict"],
      [400, { success: false, error: "This message has spaces and is long and holds " + secret }, "http_error", undefined],
      [500, { success: false }, "http_error", undefined]
    ];
    for (const [status, json, code, pipedriveCode] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json }));
      const error = await failure(run(tools({ fetch }), "pipedrive_get_deal", { id: 7 }));
      expect(error).toBeInstanceOf(pipedrive.PipedriveToolError);
      expect(error).toMatchObject({ code, status, pipedriveCode });
      expect(error.message).toContain(String(status));
      expect(error.message).not.toContain(secret);
      expect(error.message).not.toContain(TOKEN);
      expect(JSON.stringify(error)).not.toContain(secret);
    }
    const garbage = fakeFetch(() => ({ text: "<html>not json</html>" }));
    expect((await failure(run(tools({ fetch: garbage.fetch }), "pipedrive_get_deal", { id: 7 }))).code).toBe("invalid_response");
    const refused = fakeFetch(() => ({ json: { success: false, error: "x" } }));
    expect((await failure(run(tools({ fetch: refused.fetch }), "pipedrive_get_deal", { id: 7 }))).code).toBe("invalid_response");
    const dropped: PipedriveFetch = async () => { throw new Error(`connect failed ${TOKEN}`); };
    expect((await failure(run(tools({ fetch: dropped }), "pipedrive_get_deal", { id: 7 }))).message).not.toContain(TOKEN);
  });

  it("retries a 429 once with a capped Retry-After for reads and never retries a write on 5xx", async () => {
    vi.useFakeTimers();
    const ok = { json: { success: true, data: DEAL } };
    const limited = fakeFetch((_request, index) => index === 0 ? { status: 429, json: { success: false, error: "TooMany" }, headers: { "retry-after": "2" } } : ok);
    const first = run(tools({ fetch: limited.fetch }), "pipedrive_get_deal", { id: 7 });
    await vi.advanceTimersByTimeAsync(1900);
    expect(limited.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    await expect(first).resolves.toMatchObject({ id: 7 });
    expect(limited.requests).toHaveLength(2);

    const huge = fakeFetch((_request, index) => index === 0 ? { status: 429, headers: { "retry-after": "99999" } } : ok);
    const second = run(tools({ fetch: huge.fetch }), "pipedrive_get_deal", { id: 7 });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(huge.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(second).resolves.toMatchObject({ id: 7 });

    const always = fakeFetch(() => ({ status: 429, headers: { "retry-after": "1" } }));
    const third = failure(run(tools({ fetch: always.fetch }), "pipedrive_get_deal", { id: 7 }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await third).toMatchObject({ code: "rate_limited", status: 429 });
    expect(always.requests).toHaveLength(2);

    const write = fakeFetch(() => ({ status: 429, headers: { "retry-after": "1" } }));
    expect(await failure(run(tools({ fetch: write.fetch }), "pipedrive_create_deal", { title: "t" }))).toMatchObject({ code: "rate_limited" });
    expect(write.requests).toHaveLength(1);
    const broken = fakeFetch(() => ({ status: 503 }));
    expect(await failure(run(tools({ fetch: broken.fetch }), "pipedrive_update_deal", { id: 7, status: "won" }))).toMatchObject({ code: "http_error", status: 503 });
    expect(broken.requests).toHaveLength(1);
  });

  it("asks getToken for the token on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { success: true, data: DEAL } }));
    let count = 0;
    const map = new Map(pipedrive.createPipedriveTools({ companyDomain: DOMAIN, getToken: async () => `fixture-token-${++count}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "pipedrive_get_deal", { id: 7 });
    await run(map, "pipedrive_get_deal", { id: 7 });
    expect(requests.map((request) => request.headers["x-api-token"])).toEqual(["fixture-token-1", "fixture-token-2"]);

    const rejecting = new Map(pipedrive.createPipedriveTools({ companyDomain: DOMAIN, getToken: async () => { throw new Error("boom-secret-detail"); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await failure(run(rejecting, "pipedrive_get_deal", { id: 7 }));
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("boom-secret-detail");
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch();
    expect(() => pipedrive.createPipedriveTools(Object.create({ token: TOKEN, companyDomain: DOMAIN, fetch }) as PipedriveToolsOptions)).toThrow(TypeError);
    const inherited = Object.assign(Object.create({ readOnly: true, allowDelete: false, maxResults: 1 }) as object, { token: TOKEN, companyDomain: DOMAIN, fetch }) as PipedriveToolsOptions;
    expect(pipedrive.createPipedriveTools(inherited).map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS, "pipedrive_delete_deal"]);
    const map = tools({ fetch });
    expect((await failure(run(map, "pipedrive_get_deal", Object.create({ id: 7 }) as JsonObject))).code).toBe("invalid_input");
    expect((await failure(run(map, "pipedrive_create_deal", Object.create({ title: "inherited" }) as JsonObject))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  function createModel() {
    return scriptedModel({ id: "pipedrive-model", turns: [
      { toolCalls: [{ id: "call-1", name: "pipedrive_create_deal", arguments: { title: "Big deal", value: 100 } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Pipedrive is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { success: true, data: DEAL } }));
    const model = createModel();
    const output = await runAgent({ name: "Sales", model: model.id, tools: pipedrive.createPipedriveTools({ token: TOKEN, companyDomain: DOMAIN, fetch }) }, "Add the deal.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "pipedrive_create_deal", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);

    const approvedModel = createModel();
    const approved = await runAgent({ name: "Sales", model: approvedModel.id, tools: pipedrive.createPipedriveTools({ token: TOKEN, companyDomain: DOMAIN, fetch }) }, "Add the deal.", {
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
    const error = await failure(run(tools({ fetch }), "pipedrive_get_deal", { id: 7 }, { signal: controller.signal } as ToolExecutionContext));
    expect(error.code).toBe("aborted");
    expect(requests).toHaveLength(0);
  });
});
