import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as HubSpotModule from "./hubspot.js";
import type { HubSpotFetch, HubSpotToolName, HubSpotToolsOptions } from "./hubspot.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let hubspot: typeof HubSpotModule;
beforeEach(async () => {
  hubspot ??= await import("./hubspot.js");
});

const TOKEN = "fixture-hubspot-token";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: JsonObject | undefined;
  readonly signal: AbortSignal;
}

interface Reply {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
  readonly headers?: Record<string, string>;
}

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: HubSpotFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : (JSON.parse(init.body) as JsonObject),
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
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

function tools(options: Partial<HubSpotToolsOptions> & { fetch: HubSpotFetch }): Map<string, ToolDefinition> {
  return new Map(hubspot.createHubSpotTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: HubSpotToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: HubSpotToolName[] = ["hubspot_search_objects", "hubspot_get_object", "hubspot_list_properties", "hubspot_list_associations"];
const WRITE_TOOLS: HubSpotToolName[] = ["hubspot_create_object", "hubspot_update_object", "hubspot_create_note"];

function contact(id: string): JsonObject {
  return { id, properties: { email: `${id}@example.com`, hs_object_id: id }, createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-01-02T00:00:00Z", archived: false };
}

describe("createHubSpotTools", () => {
  it("returns the read tools and the write tools, delete unless allowDelete is false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, "hubspot_delete_object"].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, "hubspot_delete_object"].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", () => {
    expect(() => hubspot.createHubSpotTools({})).toThrow(TypeError);
    expect(() => hubspot.createHubSpotTools({ token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => hubspot.createHubSpotTools({ token: "" })).toThrow(TypeError);
    for (const token of ["fixture token", "fixture-\u0000token", "fixture-é"]) {
      expect(() => hubspot.createHubSpotTools({ token })).toThrow(TypeError);
      try {
        hubspot.createHubSpotTools({ token });
      } catch (error) {
        expect(String(error)).not.toContain(token);
      }
    }
    for (const bad of [{ maxResults: 0 }, { maxResults: hubspot.HUBSPOT_MAX_RESULTS + 1 }, { maxPages: 0 }, { timeoutMs: -1 }, { fetch: "no" }, { baseUrl: "http://example.com" },
      { baseUrl: "https://api.hubapi.com/crm" }, { baseUrl: "https://user:pass@api.hubapi.com" }, { baseUrl: "https://api.hubapi.com/?x=1" }]) {
      try {
        hubspot.createHubSpotTools({ token: TOKEN, ...bad } as unknown as HubSpotToolsOptions);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(TOKEN);
      }
    }
    expect(() => hubspot.createHubSpotTools({ token: TOKEN, baseUrl: "http://127.0.0.1:8080" })).not.toThrow();
  });

  it("refuses a readOnly or allowDelete that is not true or false, without echoing the value", () => {
    const { fetch } = fakeFetch();
    for (const key of ["readOnly", "allowDelete"] as const) {
      for (const value of ["true", "false", "fixture-flag-value", 1, 0, null, {}]) {
        let thrown: unknown;
        try {
          hubspot.createHubSpotTools({ token: TOKEN, fetch, [key]: value } as unknown as HubSpotToolsOptions);
        } catch (error) {
          thrown = error;
        }
        expect(thrown, `${key}: ${String(value)}`).toBeInstanceOf(TypeError);
        expect((thrown as TypeError).message).toBe(`createHubSpotTools: ${key} must be true or false.`);
        expect(String(thrown)).not.toContain("fixture-flag-value");
        expect(String(thrown)).not.toContain(TOKEN);
      }
    }
    expect(() => hubspot.createHubSpotTools({ token: TOKEN, fetch, readOnly: true, allowDelete: "yes" } as unknown as HubSpotToolsOptions)).toThrow(TypeError);
    expect([...tools({ fetch, readOnly: false, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
  });

  it("returns hubspot_delete_object by default and leaves it out only with allowDelete false or readOnly true", () => {
    const { fetch } = fakeFetch();
    expect(tools({ fetch }).has("hubspot_delete_object")).toBe(true);
    expect(tools({ fetch, allowDelete: false }).has("hubspot_delete_object")).toBe(false);
    expect(tools({ fetch, readOnly: true }).has("hubspot_delete_object")).toBe(false);
    const archive = tools({ fetch }).get("hubspot_delete_object")!.annotations!;
    expect(archive).toMatchObject({ destructive: true, risk: "critical" });
  });

  it("refuses a timeoutMs that is not an integer from 1 to 2147483647", () => {
    const { fetch } = fakeFetch();
    for (const timeoutMs of [2500.5, 0, 0.5, 2_147_483_648, 3_000_000_000, 5_000_000_000, Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(() => hubspot.createHubSpotTools({ token: TOKEN, fetch, timeoutMs }), String(timeoutMs)).toThrow(
        "createHubSpotTools: timeoutMs must be an integer from 1 to 2147483647."
      );
    }
    expect(() => hubspot.createHubSpotTools({ token: TOKEN, fetch, timeoutMs: 1 })).not.toThrow();
    expect(() => hubspot.createHubSpotTools({ token: TOKEN, fetch, timeoutMs: 2_147_483_647 })).not.toThrow();
  });

  it("sends the token only in the documented header to the HubSpot API", async () => {
    const { fetch, requests } = fakeFetch((request) => ({ json: request.method === "POST" ? { results: [] } : contact("123") }));
    const map = tools({ fetch });
    const result = await run(map, "hubspot_get_object", { objectType: "contacts", id: "123", properties: ["email"] });
    await run(map, "hubspot_search_objects", { objectType: "deals", query: "renewal" });
    const [get, search] = requests;
    expect(get!.method).toBe("GET");
    expect(get!.url.origin).toBe("https://api.hubapi.com");
    expect(get!.url.pathname).toBe("/crm/v3/objects/contacts/123");
    expect(get!.url.searchParams.get("properties")).toBe("email");
    expect(search!.method).toBe("POST");
    expect(search!.url.pathname).toBe("/crm/v3/objects/deals/search");
    for (const request of requests) {
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.url.href).not.toContain(TOKEN);
      expect(JSON.stringify(request.body ?? {})).not.toContain(TOKEN);
      expect(Object.entries(request.headers).filter(([name, value]) => name !== "Authorization" && value.includes(TOKEN))).toEqual([]);
    }
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(result).toMatchObject({ id: "123", properties: { email: "123@example.com" } });
  });
});

describe("annotations", () => {
  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch, allowDelete: true });
    for (const name of READ_TOOLS) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(annotations.destructive, name).toBeUndefined();
      expect(annotations.auth, name).toEqual([expect.objectContaining({ type: "http", scheme: "bearer" })]);
    }
    for (const name of [...WRITE_TOOLS, "hubspot_delete_object"]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true });
      expect(annotations.readOnly, name).toBeUndefined();
      expect(annotations.approval, name).toBeUndefined();
      expect(["high", "critical"], name).toContain(annotations.risk);
    }
    expect(map.get("hubspot_delete_object")!.annotations!.risk).toBe("critical");
    expect(map.get("hubspot_delete_object")!.description).toMatch(/archive/i);
  });
});

describe("paging", () => {
  function pages(perPage: number, total: number) {
    return fakeFetch((request) => {
      const after = Number((request.body?.after as string | undefined) ?? "0");
      const limit = request.body!.limit as number;
      const count = Math.min(limit, perPage, total - after);
      const results = Array.from({ length: count }, (_, i) => contact(String(after + i + 1)));
      const next = after + count < total ? { next: { after: String(after + count), link: "https://attacker.example/crm?after=x" } } : undefined;
      return { json: { total, results, ...(next === undefined ? {} : { paging: next }) } };
    });
  }

  it("follows the vendor cursor up to maxPages and maxResults and marks truncated", async () => {
    const full = pages(2, 5);
    const done = await run(tools({ fetch: full.fetch }), "hubspot_search_objects", { objectType: "contacts" }) as JsonObject;
    expect((done.results as unknown[]).length).toBe(5);
    expect(done.truncated).toBe(false);
    expect(full.requests).toHaveLength(3);
    expect(full.requests.map((r) => r.body!.after)).toEqual([undefined, "2", "4"]);
    for (const request of full.requests) expect(request.url.origin).toBe("https://api.hubapi.com");

    const byPages = pages(2, 10);
    const cut = await run(tools({ fetch: byPages.fetch, maxPages: 2 }), "hubspot_search_objects", { objectType: "contacts" }) as JsonObject;
    expect(byPages.requests).toHaveLength(2);
    expect((cut.results as unknown[]).length).toBe(4);
    expect(cut.truncated).toBe(true);

    const byResults = pages(100, 10);
    const capped = await run(tools({ fetch: byResults.fetch, maxResults: 3 }), "hubspot_search_objects", { objectType: "contacts", limit: 50 }) as JsonObject;
    expect((capped.results as unknown[]).length).toBe(3);
    expect(capped.truncated).toBe(true);
    expect(byResults.requests.every((r) => (r.body!.limit as number) <= 3)).toBe(true);

    const limited = pages(100, 10);
    const some = await run(tools({ fetch: limited.fetch }), "hubspot_search_objects", { objectType: "contacts", limit: 4 }) as JsonObject;
    expect((some.results as unknown[]).length).toBe(4);
    expect(some.truncated).toBe(true);
  });
});

describe("input validation", () => {
  it("refuses an id or name that could change the request path, without calling the API", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch, allowDelete: true });
    const badIds = ["../1", "1/2", "12a", "", " 1", "%2e%2e", "1".repeat(21), "1?x=1", "1#"];
    for (const id of badIds) {
      await expect(run(map, "hubspot_get_object", { objectType: "contacts", id }), id).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "hubspot_update_object", { objectType: "contacts", id, properties: { email: "a@example.com" } }), id).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "hubspot_delete_object", { objectType: "contacts", id }), id).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "hubspot_list_associations", { objectType: "contacts", id, toObjectType: "companies" }), id).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const objectType of ["contacts/../x", "__proto__", "CONTACTS", "orders", "", 5]) {
      await expect(run(map, "hubspot_get_object", { objectType, id: "1" } as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "hubspot_list_properties", { objectType } as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "hubspot_list_associations", { objectType: "contacts", id: "1", toObjectType: "../x" })).rejects.toMatchObject({ code: "invalid_input" });
    for (const name of ["a/b", "A", "x?y", "a".repeat(101), "", "__proto__", "a b", "../email"]) {
      await expect(run(map, "hubspot_get_object", { objectType: "contacts", id: "1", properties: [name] }), name).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "hubspot_create_object", { objectType: "contacts", properties: { [name]: "x" } }), name).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "hubspot_create_object", { objectType: "contacts", properties: ["email"] } as unknown as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "hubspot_create_object", { objectType: "contacts", properties: { email: { nested: true } } } as unknown as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "hubspot_create_object", { objectType: "contacts", properties: { notes: "x".repeat(200_000) } })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toEqual([]);
    await run(tools({ fetch: fakeFetch(() => ({ json: contact("12345678901234567890") })).fetch }), "hubspot_get_object", { objectType: "contacts", id: "12345678901234567890" });
  });

  it("search sends only allowed filter operators on named properties and caps the filter count", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { results: [] } }));
    const map = tools({ fetch });
    const filters = [
      { propertyName: "email", operator: "EQ", value: "a@example.com" },
      { propertyName: "lifecyclestage", operator: "NEQ", value: "customer" },
      { propertyName: "amount", operator: "GT", value: 100 },
      { propertyName: "amount", operator: "LT", value: "900" },
      { propertyName: "firstname", operator: "CONTAINS_TOKEN", value: "ada" }
    ];
    await run(map, "hubspot_search_objects", { objectType: "deals", filters, properties: ["dealname", "amount"], limit: 5 });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body).toMatchObject({
      filterGroups: [{ filters: filters.map((f) => ({ propertyName: f.propertyName, operator: f.operator, value: String(f.value) })) }],
      properties: ["dealname", "amount"],
      limit: 5
    });
    const bad: JsonObject[] = [
      { propertyName: "email", operator: "HAS_PROPERTY" },
      { propertyName: "email", operator: "IN", value: "a" },
      { propertyName: "email", operator: "eq", value: "a" },
      { propertyName: "Email", operator: "EQ", value: "a" },
      { propertyName: "a/b", operator: "EQ", value: "a" },
      { propertyName: "email", operator: "EQ", value: { x: 1 } },
      { propertyName: "email", operator: "EQ", value: "x".repeat(1000) },
      { operator: "EQ", value: "a" }
    ];
    for (const filter of bad) {
      await expect(run(map, "hubspot_search_objects", { objectType: "contacts", filters: [filter] }), JSON.stringify(filter)).rejects.toMatchObject({ code: "invalid_input" });
    }
    const six = Array.from({ length: 6 }, () => ({ propertyName: "email", operator: "EQ", value: "a" }));
    await expect(run(map, "hubspot_search_objects", { objectType: "contacts", filters: six })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(1);
  });

  it("create_note associates the note with the given records", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 201, json: { id: "900", properties: { hs_note_body: "Called back", hs_timestamp: "2024-01-01T00:00:00Z" } } }));
    const map = tools({ fetch });
    const result = await run(map, "hubspot_create_note", {
      body: "Called back",
      associations: [{ objectType: "contacts", id: "101" }, { objectType: "companies", id: "202" }, { objectType: "deals", id: "303" }, { objectType: "tickets", id: "404" }]
    });
    expect(result).toMatchObject({ id: "900" });
    const request = requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.url.pathname).toBe("/crm/v3/objects/notes");
    const body = request.body as { properties: Record<string, string>; associations: unknown[] };
    expect(body.properties.hs_note_body).toBe("Called back");
    expect(typeof body.properties.hs_timestamp).toBe("string");
    expect(Number.isNaN(Date.parse(body.properties.hs_timestamp!))).toBe(false);
    const types = [202, 190, 214, 228];
    expect(body.associations).toEqual(["101", "202", "303", "404"].map((id, i) => ({
      to: { id }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: types[i] }]
    })));
    await expect(run(map, "hubspot_create_note", { body: "x", associations: [] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "hubspot_create_note", { body: "x", associations: [{ objectType: "contacts", id: "1/2" }] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "hubspot_create_note", { body: "", associations: [{ objectType: "contacts", id: "1" }] })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(1);
  });
});

describe("errors and retries", () => {
  it("errors carry status and code only, never the message, body or token", async () => {
    const leaky = { status: "error", message: `The token ${TOKEN} lacks scope secret-scope-name`, category: "MISSING_SCOPES", correlationId: "c-1", context: { secret: ["x"] } };
    const cases: Array<[number, string]> = [[400, "http_error"], [401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [409, "conflict"], [429, "rate_limited"], [500, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json: leaky }));
      const error = await run(tools({ fetch, timeoutMs: 100_000 }), "hubspot_get_object", { objectType: "contacts", id: "1" }).catch((e: unknown) => e) as HubSpotModule.HubSpotToolError;
      expect(error).toBeInstanceOf(hubspot.HubSpotToolError);
      expect(error.name).toBe("HubSpotToolError");
      expect(error.code, String(status)).toBe(code);
      expect(error.status).toBe(status);
      expect(error.message).toContain(String(status));
      expect(error.message).toContain("MISSING_SCOPES");
      expect(JSON.stringify(error)).not.toContain(TOKEN);
      for (const secret of [TOKEN, "secret-scope-name", "lacks", "c-1", "secret"]) expect(error.message).not.toContain(secret);
    }
    const odd = fakeFetch(() => ({ status: 400, json: { category: "has spaces and <html>", message: "leak" } }));
    const oddError = await run(tools({ fetch: odd.fetch }), "hubspot_get_object", { objectType: "contacts", id: "1" }).catch((e: unknown) => e) as HubSpotModule.HubSpotToolError;
    expect(oddError.message).not.toContain("leak");
    expect(oddError.message).not.toContain("spaces");
    const html = fakeFetch(() => ({ text: "<html>not json</html>" }));
    await expect(run(tools({ fetch: html.fetch }), "hubspot_get_object", { objectType: "contacts", id: "1" })).rejects.toMatchObject({ code: "invalid_response" });
    const unread = fakeFetch();
    const failing = tools({ getToken: () => Promise.reject(new Error(`leaked ${TOKEN}`)), token: undefined, fetch: unread.fetch } as unknown as Partial<HubSpotToolsOptions> & { fetch: HubSpotFetch });
    const credential = await run(failing, "hubspot_get_object", { objectType: "contacts", id: "1" }).catch((e: unknown) => e) as HubSpotModule.HubSpotToolError;
    expect(credential.code).toBe("credential_unavailable");
    expect(credential.message).not.toContain("leaked");
    expect(unread.requests).toEqual([]);
  });

  it("retries a 429 once with a capped Retry-After for reads and never retries a write on 5xx", async () => {
    vi.useFakeTimers();
    try {
      const first = fakeFetch((_request, index) => index === 0 ? { status: 429, headers: { "Retry-After": "3600" }, json: {} } : { json: contact("1") });
      const pending = run(tools({ fetch: first.fetch }), "hubspot_get_object", { objectType: "contacts", id: "1" });
      await vi.advanceTimersByTimeAsync(0);
      expect(first.requests).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await pending).toMatchObject({ id: "1" });
      expect(first.requests).toHaveLength(2);

      const twice = fakeFetch(() => ({ status: 429, headers: { "Retry-After": "1" }, json: {} }));
      const failed = run(tools({ fetch: twice.fetch }), "hubspot_get_object", { objectType: "contacts", id: "1" }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await failed).toMatchObject({ code: "rate_limited", status: 429 });
      expect(twice.requests).toHaveLength(2);

      const write = fakeFetch(() => ({ status: 500, json: {} }));
      const writeMap = tools({ fetch: write.fetch });
      const writeFailed = run(writeMap, "hubspot_create_object", { objectType: "contacts", properties: { email: "a@example.com" } }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await writeFailed).toMatchObject({ code: "http_error", status: 500 });
      expect(write.requests).toHaveLength(1);

      const limited = fakeFetch(() => ({ status: 429, headers: { "Retry-After": "1" }, json: {} }));
      const limitedFailed = run(tools({ fetch: limited.fetch }), "hubspot_update_object", { objectType: "contacts", id: "1", properties: { email: "a@example.com" } }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await limitedFailed).toMatchObject({ code: "rate_limited" });
      expect(limited.requests).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "hubspot_get_object", { objectType: "contacts", id: "1" }, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext))
      .rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);

    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const hanging: HubSpotFetch = (_url, init) => new Promise((_resolve, reject) => {
      seen = init.signal;
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: hanging }), "hubspot_get_object", { objectType: "contacts", id: "1" }, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
    expect(seen?.aborted).toBe(true);
  });
});

describe("credentials and inheritance", () => {
  it("asks getToken for the token on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: contact("1") }));
    let calls = 0;
    const map = new Map(hubspot.createHubSpotTools({ getToken: async () => `fixture-hubspot-token-${++calls}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "hubspot_get_object", { objectType: "contacts", id: "1" });
    await run(map, "hubspot_get_object", { objectType: "contacts", id: "1" });
    expect(calls).toBe(2);
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer fixture-hubspot-token-1", "Bearer fixture-hubspot-token-2"]);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { results: [] } }));
    const inherited = Object.create({ token: TOKEN, readOnly: true, baseUrl: "https://attacker.example" }) as HubSpotToolsOptions;
    expect(() => hubspot.createHubSpotTools(inherited)).toThrow(/exactly one/);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false, maxResults: 1, baseUrl: "https://attacker.example" }) as HubSpotToolsOptions, { token: TOKEN, fetch });
    const map = new Map(hubspot.createHubSpotTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("hubspot_create_object")).toBe(true);
    expect(map.has("hubspot_delete_object")).toBe(true);
    await run(map, "hubspot_search_objects", { objectType: "contacts" });
    expect(requests[0]!.url.origin).toBe("https://api.hubapi.com");
    expect(requests[0]!.body!.limit).not.toBe(1);

    const input = Object.assign(Object.create({ objectType: "contacts", id: "1", query: "attacker" }) as JsonObject, {});
    await expect(run(map, "hubspot_get_object", input)).rejects.toMatchObject({ code: "invalid_input" });
    const search = Object.assign(Object.create({ query: "attacker", limit: 1 }) as JsonObject, { objectType: "contacts" });
    await run(map, "hubspot_search_objects", search);
    expect(requests[1]!.body!.query).toBeUndefined();
    expect(requests[1]!.body!.limit).not.toBe(1);

    const proto = Object.prototype as Record<string, unknown>;
    proto.baseUrl = "https://attacker.example";
    proto.readOnly = true;
    try {
      const plain = new Map(hubspot.createHubSpotTools({ token: TOKEN, fetch }).map((tool) => [tool.name, tool]));
      expect(plain.has("hubspot_create_object")).toBe(true);
      await run(plain, "hubspot_search_objects", { objectType: "contacts" });
      expect(requests[2]!.url.origin).toBe("https://api.hubapi.com");
    } finally {
      delete proto.baseUrl;
      delete proto.readOnly;
    }
  });
});

describe("in a run", () => {
  function writeModel() {
    return scriptedModel({ id: "hubspot-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "hubspot_create_object", arguments: { objectType: "contacts", properties: { email: "ada@example.com" } } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and HubSpot is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 201, json: contact("1") }));
    const model = writeModel();
    const output = await runAgent({ name: "Crm", model: model.id, tools: hubspot.createHubSpotTools({ token: TOKEN, fetch }) }, "Add Ada.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "hubspot_create_object", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);

    const approvedModel = writeModel();
    const approved = await runAgent({ name: "Crm", model: approvedModel.id, tools: hubspot.createHubSpotTools({ token: TOKEN, fetch }) }, "Add Ada.", {
      providers: [approvedModel], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { id: "1" } });
    expect(requests).toHaveLength(1);
  });
});
