import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as KlaviyoModule from "./klaviyo.js";
import type { KlaviyoFetch, KlaviyoToolName, KlaviyoToolsOptions } from "./klaviyo.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let klaviyo: typeof KlaviyoModule;
beforeEach(async () => {
  klaviyo ??= await import("./klaviyo.js");
});

const KEY = "fixture-klaviyo-token";
const BASE = "https://a.klaviyo.com/api";

interface Recorded {
  readonly method: string;
  readonly rawUrl: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal: AbortSignal;
  readonly redirect: string | undefined;
}

function fakeFetch(reply: (request: Recorded) => { status?: number; json?: unknown; text?: string } = () => ({ json: { data: [] } })) {
  const requests: Recorded[] = [];
  const fetch: KlaviyoFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      rawUrl: url,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      signal: init.signal,
      redirect: init.redirect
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

function tools(options: Partial<KlaviyoToolsOptions> & { fetch: KlaviyoFetch }): Map<string, ToolDefinition> {
  return new Map(klaviyo.createKlaviyoTools({ apiKey: KEY, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: KlaviyoToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: KlaviyoToolName[] = [
  "klaviyo_find_profiles", "klaviyo_list_lists", "klaviyo_list_segments", "klaviyo_list_campaigns", "klaviyo_get_metric_aggregates"
];
const WRITE_TOOLS: KlaviyoToolName[] = ["klaviyo_upsert_profile", "klaviyo_subscribe_to_list", "klaviyo_send_campaign"];
const DELETE_TOOLS: KlaviyoToolName[] = ["klaviyo_delete_profile"];

const PROFILE = {
  type: "profile", id: "01HPROFILE1",
  attributes: {
    email: "ada@example.com", phone_number: "+15550100", external_id: "ext-1", first_name: "Ada", last_name: "Lovelace",
    created: "2024-01-01T00:00:00+00:00", updated: "2024-02-01T00:00:00+00:00",
    location: { address1: "1 Analytical Way" }, properties: { secret_note: "x" }, subscriptions: { email: { marketing: {} } }
  },
  relationships: { lists: { links: { self: "https://a.klaviyo.com/api/profiles/01HPROFILE1/relationships/lists" } } },
  links: { self: "https://a.klaviyo.com/api/profiles/01HPROFILE1" }
};

function listPage(ids: string[], next?: string): { json: unknown } {
  return {
    json: {
      data: ids.map((id) => ({ type: "list", id, attributes: { name: `List ${id}`, created: "2024-01-01T00:00:00+00:00", updated: "2024-01-02T00:00:00+00:00", opt_in_process: "single_opt_in" }, links: { self: `${BASE}/lists/${id}` } })),
      links: { self: `${BASE}/lists`, ...(next === undefined ? {} : { next }) }
    }
  };
}

describe("createKlaviyoTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    const { fetch } = fakeFetch();
    expect(() => klaviyo.createKlaviyoTools({ fetch } as KlaviyoToolsOptions)).toThrow(TypeError);
    expect(() => klaviyo.createKlaviyoTools({ fetch, apiKey: KEY, getApiKey: () => KEY })).toThrow(TypeError);
    expect(() => klaviyo.createKlaviyoTools(null as unknown as KlaviyoToolsOptions)).toThrow(TypeError);
    expect(() => klaviyo.createKlaviyoTools({ fetch, apiKey: "" })).toThrow(TypeError);
    expect(() => klaviyo.createKlaviyoTools({ fetch, getApiKey: "x" as unknown as () => string })).toThrow(TypeError);
    for (const bad of ["has space", "line\nbreak", 5 as unknown as string]) {
      let message = "";
      try {
        klaviyo.createKlaviyoTools({ fetch, apiKey: bad });
      } catch (error) {
        message = String((error as Error).message);
        expect(error).toBeInstanceOf(TypeError);
      }
      expect(message).not.toBe("");
      expect(message).not.toContain("has space");
      expect(message).not.toContain("line");
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    const { fetch } = fakeFetch();
    for (const name of ["readOnly", "allowDelete"] as const) {
      for (const bad of ["false", "true", 0, 1, null]) {
        expect(() => klaviyo.createKlaviyoTools({ apiKey: KEY, fetch, [name]: bad } as unknown as KlaviyoToolsOptions)).toThrow(TypeError);
      }
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2147483648, "100", null]) {
      expect(() => klaviyo.createKlaviyoTools({ apiKey: KEY, fetch, timeoutMs: bad } as unknown as KlaviyoToolsOptions)).toThrow(TypeError);
    }
    for (const bad of [0, 1.5, klaviyo.KLAVIYO_MAX_RESULTS + 1, "5"]) {
      expect(() => klaviyo.createKlaviyoTools({ apiKey: KEY, fetch, maxResults: bad } as unknown as KlaviyoToolsOptions)).toThrow(TypeError);
    }
    for (const bad of [0, 1.5, "5"]) {
      expect(() => klaviyo.createKlaviyoTools({ apiKey: KEY, fetch, maxPages: bad } as unknown as KlaviyoToolsOptions)).toThrow(TypeError);
    }
    expect(() => klaviyo.createKlaviyoTools({ apiKey: KEY, fetch, timeoutMs: 2147483647, readOnly: false, allowDelete: true })).not.toThrow();
    expect(() => klaviyo.createKlaviyoTools({ apiKey: KEY, fetch, timeoutMs: 1 })).not.toThrow();
    expect(klaviyo.KLAVIYO_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(map.get(name)!.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(map.get(name)!.annotations?.dataClasses?.length).toBeGreaterThan(0);
      expect(map.get(name)!.annotations?.auth?.length).toBe(1);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(["high", "critical"]).toContain(annotations.risk);
      expect(annotations.approval?.mode).not.toBe("never");
      expect(annotations.readOnly).not.toBe(true);
    }
    expect(map.get("klaviyo_send_campaign")!.annotations?.risk).toBe("critical");
    expect(map.get("klaviyo_delete_profile")!.annotations?.risk).toBe("critical");
  });

  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [PROFILE] } }));
    const map = tools({ fetch });
    await run(map, "klaviyo_find_profiles", { email: "ada@example.com" });
    const request = requests[0]!;
    expect(request.rawUrl.startsWith(`${BASE}/profiles?`)).toBe(true);
    expect(request.url.origin).toBe("https://a.klaviyo.com");
    expect(request.headers.Authorization).toBe(`Klaviyo-API-Key ${KEY}`);
    expect(request.rawUrl).not.toContain(KEY);
    expect(JSON.stringify(request.body ?? "")).not.toContain(KEY);
    const others = Object.entries(request.headers).filter(([name]) => name !== "Authorization");
    expect(JSON.stringify(others)).not.toContain(KEY);
    expect(request.redirect).toBe("manual");
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const pages: Record<string, { json: unknown }> = {
      [`${BASE}/lists`]: listPage(["1", "2"], `${BASE}/lists?page%5Bcursor%5D=c2`),
      [`${BASE}/lists?page%5Bcursor%5D=c2`]: listPage(["3", "4"], `${BASE}/lists?page%5Bcursor%5D=c3`),
      [`${BASE}/lists?page%5Bcursor%5D=c3`]: listPage(["5"])
    };
    const reply = (request: Recorded) => pages[request.rawUrl] ?? { status: 404, json: {} };
    let { fetch, requests } = fakeFetch(reply);
    let result = await run(tools({ fetch }), "klaviyo_list_lists") as { data: Array<{ id: string }>; truncated: boolean };
    expect(result.data.map((r) => r.id)).toEqual(["1", "2", "3", "4", "5"]);
    expect(result.truncated).toBe(false);
    expect(requests).toHaveLength(3);

    ({ fetch, requests } = fakeFetch(reply));
    result = await run(tools({ fetch, maxPages: 2 }), "klaviyo_list_lists") as typeof result;
    expect(result.data.map((r) => r.id)).toEqual(["1", "2", "3", "4"]);
    expect(result.truncated).toBe(true);
    expect(requests).toHaveLength(2);

    ({ fetch, requests } = fakeFetch(reply));
    result = await run(tools({ fetch, maxResults: 3 }), "klaviyo_list_lists") as typeof result;
    expect(result.data.map((r) => r.id)).toEqual(["1", "2", "3"]);
    expect(result.truncated).toBe(true);
    expect(requests.length).toBeLessThanOrEqual(2);
  });

  it("refuses a next page link on another origin", async () => {
    for (const next of ["https://evil.example/api/lists?page=2", "http://a.klaviyo.com/api/lists?page=2", "https://a.klaviyo.com.evil.example/api/lists", "https://a.klaviyo.com/other/lists", "not a url"]) {
      const { fetch, requests } = fakeFetch(() => listPage(["1"], next));
      await expect(run(tools({ fetch }), "klaviyo_list_lists")).rejects.toMatchObject({ code: "invalid_response" });
      expect(requests).toHaveLength(1);
    }
  });

  it("read tools project compact JSON", async () => {
    let { fetch } = fakeFetch(() => ({ json: { data: [PROFILE], links: { self: "x" } } }));
    const without = await run(tools({ fetch }), "klaviyo_find_profiles", { email: "ada@example.com" }) as { data: JsonObject[] };
    expect(without.data[0]).toEqual({ id: "01HPROFILE1", externalId: "ext-1", firstName: "Ada", lastName: "Lovelace", created: "2024-01-01T00:00:00+00:00", updated: "2024-02-01T00:00:00+00:00" });
    const withContact = await run(tools({ fetch }), "klaviyo_find_profiles", { email: "ada@example.com", includeContact: true }) as { data: JsonObject[] };
    expect(withContact.data[0]).toMatchObject({ id: "01HPROFILE1", email: "ada@example.com", phone: "+15550100" });
    expect(JSON.stringify(without)).not.toContain("1 Analytical Way");
    expect(JSON.stringify(withContact)).not.toContain("secret_note");
    expect(JSON.stringify(without)).not.toContain("ada@example.com");

    ({ fetch } = fakeFetch(() => ({ json: { data: [{ type: "segment", id: "S1", attributes: { name: "VIPs", is_active: true, definition: { big: "x" }, created: "c", updated: "u" }, links: { self: "s" } }] } })));
    const segments = await run(tools({ fetch }), "klaviyo_list_segments") as { data: JsonObject[] };
    expect(segments.data).toEqual([{ id: "S1", name: "VIPs", isActive: true, created: "c", updated: "u" }]);

    ({ fetch } = fakeFetch(() => ({ json: { data: [{ type: "campaign", id: "C1", attributes: { name: "Spring", status: "Draft", archived: false, audiences: { included: ["L1"] }, scheduled_at: null, created_at: "c" }, relationships: {} }] } })));
    const campaigns = await run(tools({ fetch }), "klaviyo_list_campaigns", { channel: "email" }) as { data: JsonObject[] };
    expect(campaigns.data).toEqual([{ id: "C1", name: "Spring", status: "Draft", archived: false, scheduledAt: null, createdAt: "c" }]);

    ({ fetch } = fakeFetch(() => ({ json: { data: { type: "metric-aggregate", attributes: { dates: ["2024-01-01T00:00:00+00:00"], data: [{ dimensions: [], measurements: { count: [7] } }] }, links: { self: "s" } } } })));
    const aggregates = await run(tools({ fetch }), "klaviyo_get_metric_aggregates", {
      metricId: "M1", measurements: ["count"], interval: "day", from: "2024-01-01", to: "2024-01-31"
    }) as JsonObject;
    expect(aggregates).toMatchObject({ dates: ["2024-01-01T00:00:00+00:00"], series: [{ measurements: { count: [7] } }] });

    ({ fetch } = fakeFetch(() => ({ json: { data: [] } })));
    const empty = await run(tools({ fetch }), "klaviyo_list_lists") as JsonObject;
    expect(empty).toMatchObject({ data: [], truncated: false });
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => request.url.pathname.endsWith("/profile-import")
      ? { status: 201, json: { data: { type: "profile", id: "01HNEW", attributes: { email: "a@example.com", first_name: "A" } } } }
      : request.url.pathname.endsWith("/metric-aggregates") ? { json: { data: { attributes: { dates: [], data: [] } } } } : { status: 202, text: "" });
    const map = tools({ fetch });
    const upsert = await run(map, "klaviyo_upsert_profile", { email: "a@example.com", externalId: "ext-9", properties: { plan: "pro", seats: 3, vip: true } }) as JsonObject;
    expect(upsert).toMatchObject({ id: "01HNEW" });
    expect(requests[0]).toMatchObject({ method: "POST" });
    expect(requests[0]!.url.pathname).toBe("/api/profile-import");
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(requests[0]!.body).toEqual({ data: { type: "profile", attributes: { email: "a@example.com", external_id: "ext-9", properties: { plan: "pro", seats: 3, vip: true } } } });

    await run(map, "klaviyo_subscribe_to_list", { listId: "LIST1", emails: ["a@example.com", "b@example.com"] });
    expect(requests[1]!.url.pathname).toBe("/api/profile-subscription-bulk-create-jobs");
    expect(requests[1]!.body).toEqual({
      data: {
        type: "profile-subscription-bulk-create-job",
        attributes: {
          profiles: { data: ["a@example.com", "b@example.com"].map((email) => ({ type: "profile", attributes: { email, subscriptions: { email: { marketing: { consent: "SUBSCRIBED" } } } } })) }
        },
        relationships: { list: { data: { type: "list", id: "LIST1" } } }
      }
    });

    await run(map, "klaviyo_send_campaign", { campaignId: "CAMP1" });
    expect(requests[2]!.url.pathname).toBe("/api/campaign-send-jobs");
    expect(requests[2]!.body).toEqual({ data: { type: "campaign-send-job", id: "CAMP1" } });

    await run(map, "klaviyo_delete_profile", { profileId: "1001" });
    expect(requests[3]!.url.pathname).toBe("/api/data-privacy-deletion-jobs");
    expect(requests[3]!.body).toEqual({ data: { type: "data-privacy-deletion-job", attributes: { profile: { data: { type: "profile", id: "1001" } } } } });

    await run(map, "klaviyo_get_metric_aggregates", { metricId: "M1", measurements: ["count", "sum_value"], interval: "week", from: "2024-01-01T00:00:00", to: "2024-02-01" });
    expect(requests[4]).toMatchObject({ method: "POST" });
    expect(requests[4]!.url.pathname).toBe("/api/metric-aggregates");
    expect(requests[4]!.body).toMatchObject({ data: { type: "metric-aggregate", attributes: { metric_id: "M1", measurements: ["count", "sum_value"], interval: "week" } } });
    expect(JSON.stringify(requests[4]!.body)).toContain("2024-01-01T00:00:00");
  });

  it("refuses an id or name that could change the request path, without calling Klaviyo", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const bad = ["../x", "a/b", "a?b=1", "a#b", "a b", "a%2fb", "", "x".repeat(200), "a\nb", "a\\b", "a\u0000b"];
    for (const id of bad) {
      await expect(run(map, "klaviyo_delete_profile", { profileId: id })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "klaviyo_send_campaign", { campaignId: id })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "klaviyo_subscribe_to_list", { listId: id, emails: ["a@example.com"] })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "klaviyo_get_metric_aggregates", { metricId: id, measurements: ["count"], interval: "day", from: "2024-01-01", to: "2024-01-02" })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "klaviyo_delete_profile", { profileId: 5 as unknown as string })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "klaviyo_list_campaigns", { channel: "email' or 1=1" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "klaviyo_find_profiles", {})).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "klaviyo_find_profiles", { email: "a@example.com", phone: "+1555" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "klaviyo_find_profiles", { email: "x".repeat(300) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "klaviyo_subscribe_to_list", { listId: "L1", emails: [] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "klaviyo_subscribe_to_list", { listId: "L1", emails: Array.from({ length: 101 }, (_, i) => `u${i}@example.com`) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "klaviyo_subscribe_to_list", { listId: "L1", emails: ["not-an-email"] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "klaviyo_upsert_profile", {})).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "klaviyo_upsert_profile", { email: "a@example.com", properties: { nested: { a: 1 } } as unknown as JsonObject })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "klaviyo_upsert_profile", { email: "a@example.com", properties: { big: "x".repeat(5000) } })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "klaviyo_get_metric_aggregates", { metricId: "M1", measurements: ["count"], interval: "day", from: "yesterday", to: "2024-01-02" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "klaviyo_get_metric_aggregates", { metricId: "M1", measurements: ["bogus"], interval: "day", from: "2024-01-01", to: "2024-01-02" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const detail = "secret detail ada@example.com " + KEY;
    const body = { errors: [{ id: "e1", status: 400, code: "invalid", title: "Invalid input.", detail }] };
    const cases: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [400, "http_error"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json: body }));
      const error = await run(tools({ fetch }), "klaviyo_find_profiles", { email: "ada@example.com" }).catch((e: unknown) => e) as InstanceType<typeof klaviyo.KlaviyoToolError>;
      expect(error).toBeInstanceOf(klaviyo.KlaviyoToolError);
      expect(error.code).toBe(code);
      expect(error.status).toBe(status);
      if (status !== 302) expect(error.klaviyoCode).toBe("invalid");
      expect(error.message).toContain(String(status));
      for (const secret of ["secret detail", "ada@example.com", KEY, "Invalid input"]) expect(error.message).not.toContain(secret);
    }
    const weird = fakeFetch(() => ({ status: 400, json: { errors: [{ code: "Has Spaces And " + KEY }] } }));
    const weirdError = await run(tools({ fetch: weird.fetch }), "klaviyo_list_lists").catch((e: unknown) => e) as InstanceType<typeof klaviyo.KlaviyoToolError>;
    expect(weirdError.klaviyoCode).toBeUndefined();
    expect(weirdError.message).not.toContain(KEY);

    const junk = fakeFetch(() => ({ text: "<html>not json</html>" }));
    await expect(run(tools({ fetch: junk.fetch }), "klaviyo_list_lists")).rejects.toMatchObject({ code: "invalid_response" });

    const throwing: KlaviyoFetch = async () => { throw new Error(`boom ${KEY} ada@example.com`); };
    const failure = await run(tools({ fetch: throwing }), "klaviyo_list_lists").catch((e: unknown) => e) as Error;
    expect(failure.message).not.toContain(KEY);
    expect(failure.message).not.toContain("ada@example.com");
    expect(failure).toMatchObject({ code: "http_error" });

    const slow: KlaviyoFetch = () => new Promise(() => {});
    await expect(run(tools({ fetch: slow, timeoutMs: 20 }), "klaviyo_list_lists")).rejects.toMatchObject({ code: "timeout" });
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch();
    let n = 0;
    const getApiKey = vi.fn(() => `fixture-klaviyo-token-${++n}`);
    const map = tools({ fetch, apiKey: undefined, getApiKey });
    await run(map, "klaviyo_list_lists");
    await run(map, "klaviyo_list_segments");
    expect(getApiKey).toHaveBeenCalledTimes(2);
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Klaviyo-API-Key fixture-klaviyo-token-1", "Klaviyo-API-Key fixture-klaviyo-token-2"]);

    const failing = tools({ fetch, apiKey: undefined, getApiKey: async () => { throw new Error(`vault says ${KEY}`); } });
    const error = await run(failing, "klaviyo_list_lists").catch((e: unknown) => e) as Error;
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(error.message).not.toContain("vault");
    expect(error.message).not.toContain(KEY);
    expect(requests).toHaveLength(2);

    const unusable = tools({ fetch, apiKey: undefined, getApiKey: () => "has space" });
    await expect(run(unusable, "klaviyo_list_lists")).rejects.toMatchObject({ code: "credential_unavailable" });
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch();
    const inheritedOptions = Object.create({ apiKey: KEY, readOnly: true, allowDelete: false, timeoutMs: -5 }) as KlaviyoToolsOptions;
    expect(() => klaviyo.createKlaviyoTools(Object.assign(inheritedOptions, { fetch }))).toThrow(TypeError);

    const own = Object.assign(Object.create({ readOnly: true, allowDelete: false, maxResults: 1 }) as object, { apiKey: KEY, fetch }) as KlaviyoToolsOptions;
    expect([...klaviyo.createKlaviyoTools(own).map((t) => t.name)].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());

    const map = tools({ fetch });
    const inheritedInput = Object.create({ email: "ada@example.com", profileId: "1001" }) as JsonObject;
    await expect(run(map, "klaviyo_find_profiles", inheritedInput)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "klaviyo_delete_profile", inheritedInput)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "klaviyo_upsert_profile", Object.assign(Object.create({ plan: "inherited-top" }) as object, { email: "a@example.com", properties: Object.create({ plan: "inherited-plan" }) }) as JsonObject)).resolves.toBeDefined();
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests[0]!.body)).not.toContain("inherited");
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    const getApiKey = vi.fn(() => KEY);
    const map = tools({ fetch, apiKey: undefined, getApiKey });
    const controller = new AbortController();
    controller.abort();
    await expect(run(map, "klaviyo_list_lists", {}, { signal: controller.signal } as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);

    const mid = new AbortController();
    const hang: KlaviyoFetch = () => new Promise(() => {});
    const pending = run(tools({ fetch: hang }), "klaviyo_list_lists", {}, { signal: mid.signal } as ToolExecutionContext);
    setTimeout(() => mid.abort(), 10);
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
  });

  it("sends the pinned revision header and the Klaviyo-API-Key scheme", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    await run(map, "klaviyo_list_lists");
    await run(map, "klaviyo_send_campaign", { campaignId: "C1" });
    for (const request of requests) {
      expect(request.headers.revision).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(request.headers.Authorization.startsWith("Klaviyo-API-Key ")).toBe(true);
      expect(request.headers.Accept).toContain("json");
    }
    expect(new Set(requests.map((r) => r.headers.revision)).size).toBe(1);
  });

  it("filter values are escaped", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    await run(map, "klaviyo_find_profiles", { email: "a.b+c@example.com" });
    expect(requests[0]!.url.searchParams.get("filter")).toBe('equals(email,"a.b+c@example.com")');
    await run(map, "klaviyo_find_profiles", { phone: "+15550100" });
    expect(requests[1]!.url.searchParams.get("filter")).toBe('equals(phone_number,"+15550100")');
    await run(map, "klaviyo_find_profiles", { externalId: 'x"),equals(email,"y\\z' });
    expect(requests[2]!.url.searchParams.get("filter")).toBe('equals(external_id,"x\\"),equals(email,\\"y\\\\z")');
    await run(map, "klaviyo_list_campaigns", { channel: "sms" });
    expect(requests[3]!.url.searchParams.get("filter")).toBe("equals(messages.channel,'sms')");
    expect(requests[3]!.rawUrl).not.toContain('"');
    await expect(run(map, "klaviyo_find_profiles", { email: "a\nb@example.com" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(4);
  });

  it("refuses a metric aggregate range whose from is not before its to, without calling Klaviyo", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const [from, to] of [["2024-02-01", "2024-01-01"], ["2024-01-01", "2024-01-01T00:00:00"], ["2024-01-01T12:00:00", "2024-01-01T12:00:00"]] as const) {
      await expect(run(map, "klaviyo_get_metric_aggregates", { metricId: "M1", measurements: ["count"], interval: "day", from, to })).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
  });
});

describe("in a run", () => {
  function subscribeModel() {
    return scriptedModel({ id: "klaviyo-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "klaviyo_subscribe_to_list", arguments: { listId: "LIST1", emails: ["a@example.com"] } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Klaviyo is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 202, text: "" }));
    const model = subscribeModel();
    const output = await runAgent({ name: "Marketing", model: model.id, tools: klaviyo.createKlaviyoTools({ apiKey: KEY, fetch }) }, "Subscribe a@example.com.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "klaviyo_subscribe_to_list", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(KEY);
  });

  it("asks approveTool before a write, and calls Klaviyo only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 202, text: "" }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = subscribeModel();
    await runAgent({ name: "Marketing", model: model.id, tools: klaviyo.createKlaviyoTools({ apiKey: KEY, fetch }) }, "Subscribe.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "klaviyo_subscribe_to_list" });
    expect(requests).toHaveLength(0);

    model = subscribeModel();
    const approved = await runAgent({ name: "Marketing", model: model.id, tools: klaviyo.createKlaviyoTools({ apiKey: KEY, fetch }) }, "Subscribe.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(KEY);
  });
});
