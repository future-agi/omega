import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as MixpanelModule from "./mixpanel.js";
import type { MixpanelFetch, MixpanelToolName, MixpanelToolsOptions } from "./mixpanel.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let mixpanel: typeof MixpanelModule;
beforeEach(async () => {
  mixpanel ??= await import("./mixpanel.js");
});

const USERNAME = "fixture-sa-user";
const SECRET = "fixture-mixpanel-token";
const BASIC = `Basic ${Buffer.from(`${USERNAME}:${SECRET}`).toString("base64")}`;
const TOKEN = "fixture-project-token";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
  readonly redirect: string | undefined;
  readonly signal: AbortSignal;
}

function fakeFetch(reply: (request: Recorded) => { status?: number; json?: unknown; text?: string } = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: MixpanelFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body,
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

function build(options: Partial<MixpanelToolsOptions> & { fetch: MixpanelFetch }): ToolDefinition[] {
  const base = options.getCredentials === undefined ? { username: USERNAME, secret: SECRET } : {};
  return mixpanel.createMixpanelTools({ projectId: "1001", projectToken: TOKEN, ...base, ...options });
}

function tools(options: Partial<MixpanelToolsOptions> & { fetch: MixpanelFetch }): Map<string, ToolDefinition> {
  return new Map(build(options).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: MixpanelToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: MixpanelToolName[] = ["mixpanel_segmentation", "mixpanel_funnel", "mixpanel_list_funnels", "mixpanel_query_profiles"];
const WRITE_TOOLS: MixpanelToolName[] = ["mixpanel_import_events", "mixpanel_set_profile"];
const DELETE_TOOLS: MixpanelToolName[] = ["mixpanel_delete_profile"];

const SEGMENTATION = {
  data: {
    series: ["2026-11-01", "2026-11-02"],
    values: { signup: { "2026-11-01": 10, "2026-11-02": 14 }, "$overall": { "2026-11-01": 10, "2026-11-02": 14 } }
  },
  legend_size: 2,
  computed_at: "2026-11-03T00:00:00.000000+00:00"
};

const EVENT = { event: "signup", properties: { distinct_id: "user-1", time: 1700000000, $insert_id: "ins-1", plan: "pro" } };

describe("createMixpanelTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => mixpanel.createMixpanelTools({ projectId: "1001" })).toThrow(TypeError);
    expect(() => mixpanel.createMixpanelTools({ username: USERNAME, secret: SECRET })).toThrow(/projectId/);
    expect(() => mixpanel.createMixpanelTools({ projectId: "1001", username: USERNAME })).toThrow(TypeError);
    expect(() => mixpanel.createMixpanelTools({ projectId: "1001", secret: SECRET })).toThrow(TypeError);
    expect(() => mixpanel.createMixpanelTools({ projectId: "1001", username: USERNAME, secret: SECRET, getCredentials: () => ({ username: USERNAME, secret: SECRET }) }))
      .toThrow(/exactly one/);
    expect(() => mixpanel.createMixpanelTools({ projectId: "10x1", username: USERNAME, secret: SECRET })).toThrow(TypeError);
    expect(() => mixpanel.createMixpanelTools({ projectId: "1001", username: USERNAME, secret: SECRET, region: "mars" as "eu" })).toThrow(TypeError);
    for (const bad of [{ username: "a:b", secret: SECRET }, { username: USERNAME, secret: "has space" }, { username: USERNAME, secret: "" }]) {
      try {
        mixpanel.createMixpanelTools({ projectId: "1001", ...bad });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(SECRET);
        expect(String(error)).not.toContain("has space");
      }
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    const base = { projectId: "1001", username: USERNAME, secret: SECRET, projectToken: TOKEN };
    for (const key of ["readOnly", "allowDelete"] as const) {
      for (const bad of ["false", 0, 1, null, "true"]) {
        expect(() => mixpanel.createMixpanelTools({ ...base, [key]: bad } as unknown as MixpanelToolsOptions)).toThrow(TypeError);
      }
      expect(() => mixpanel.createMixpanelTools({ ...base, [key]: false })).not.toThrow();
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2147483648, "100", null]) {
      expect(() => mixpanel.createMixpanelTools({ ...base, timeoutMs: bad } as unknown as MixpanelToolsOptions)).toThrow(TypeError);
    }
    expect(() => mixpanel.createMixpanelTools({ ...base, timeoutMs: 2147483647 })).not.toThrow();
    expect(() => mixpanel.createMixpanelTools({ ...base, timeoutMs: 1 })).not.toThrow();
    for (const bad of [0, 1.5, mixpanel.MIXPANEL_MAX_RESULTS + 1, "5"]) {
      expect(() => mixpanel.createMixpanelTools({ ...base, maxResults: bad } as unknown as MixpanelToolsOptions)).toThrow(TypeError);
    }
    for (const bad of [0, 1.5, "5"]) {
      expect(() => mixpanel.createMixpanelTools({ ...base, maxPages: bad } as unknown as MixpanelToolsOptions)).toThrow(TypeError);
    }
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(map.get(name)!.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(map.get(name)!.annotations?.auth?.length).toBeGreaterThan(0);
      expect(map.get(name)!.annotations?.dataClasses?.length).toBeGreaterThan(0);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(["high", "critical"]).toContain(annotations?.risk);
      expect(annotations?.approval?.mode).not.toBe("never");
    }
    expect(map.get("mixpanel_delete_profile")!.annotations?.risk).toBe("critical");
    expect(map.get("mixpanel_import_events")!.annotations?.risk).toBe("high");
  });

  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.url.pathname === "/import") return { json: { code: 200, status: "OK", num_records_imported: 1 } };
      if (request.url.hostname === "api.mixpanel.com") return { json: 1 };
      return { json: request.url.pathname.endsWith("/engage") ? { results: [], page: 0, page_size: 1000, session_id: "s1", total: 0 } : SEGMENTATION };
    });
    const map = tools({ fetch });
    await run(map, "mixpanel_segmentation", { event: "signup", fromDate: "2026-11-01", toDate: "2026-11-02" });
    await run(map, "mixpanel_query_profiles", { distinctIds: ["user-1"] });
    await run(map, "mixpanel_import_events", { events: [EVENT] });
    await run(map, "mixpanel_set_profile", { distinctId: "user-1", set: { plan: "pro" } });
    expect(requests.map((r) => r.url.origin)).toEqual(["https://mixpanel.com", "https://mixpanel.com", "https://api.mixpanel.com", "https://api.mixpanel.com"]);
    for (const request of requests) {
      expect(request.headers.Authorization).toBe(BASIC);
      expect(request.redirect).toBe("manual");
      expect(request.url.href).not.toContain(SECRET);
      expect(request.url.searchParams.get("project_id")).toBe("1001");
      expect(request.body ?? "").not.toContain(SECRET);
    }
    const eu = fakeFetch((request) => ({ json: request.url.pathname === "/import" ? { code: 200, status: "OK", num_records_imported: 1 } : SEGMENTATION }));
    await run(tools({ fetch: eu.fetch, region: "eu" }), "mixpanel_segmentation", { event: "signup", fromDate: "2026-11-01", toDate: "2026-11-02" });
    await run(tools({ fetch: eu.fetch, region: "eu" }), "mixpanel_import_events", { events: [EVENT] });
    expect(eu.requests.map((r) => r.url.origin)).toEqual(["https://eu.mixpanel.com", "https://api-eu.mixpanel.com"]);
    const india = fakeFetch(() => ({ json: SEGMENTATION }));
    await run(tools({ fetch: india.fetch, region: "in" }), "mixpanel_segmentation", { event: "signup", fromDate: "2026-11-01", toDate: "2026-11-02" });
    expect(india.requests[0]!.url.origin).toBe("https://in.mixpanel.com");
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const profile = (n: number) => ({ $distinct_id: `user-${n}`, $properties: { $email: `u${n}@example.com`, plan: "pro" } });
    const { fetch, requests } = fakeFetch((request) => {
      const page = Number(request.url.searchParams.get("page") ?? "0");
      return { json: { page, page_size: 2, session_id: "sess-1", status: "ok", total: 100, results: [profile(page * 2), profile(page * 2 + 1)] } };
    });
    const limited = await run(tools({ fetch, maxResults: 5, maxPages: 10 }), "mixpanel_query_profiles", {}) as { profiles: unknown[]; truncated: boolean };
    expect(limited.profiles).toHaveLength(5);
    expect(limited.truncated).toBe(true);
    expect(requests).toHaveLength(3);
    expect(requests[0]!.url.searchParams.get("session_id")).toBeNull();
    expect(requests[1]!.url.searchParams.get("session_id")).toBe("sess-1");
    expect(requests[1]!.url.searchParams.get("page")).toBe("1");

    requests.length = 0;
    const paged = await run(tools({ fetch, maxResults: 100, maxPages: 2 }), "mixpanel_query_profiles", {}) as { profiles: unknown[]; truncated: boolean };
    expect(requests).toHaveLength(2);
    expect(paged.profiles).toHaveLength(4);
    expect(paged.truncated).toBe(true);

    const last = fakeFetch(() => ({ json: { page: 0, page_size: 5, session_id: "s", total: 1, results: [profile(0)] } }));
    const whole = await run(tools({ fetch: last.fetch }), "mixpanel_query_profiles", {}) as { profiles: unknown[]; truncated: boolean };
    expect(last.requests).toHaveLength(1);
    expect(whole).toMatchObject({ truncated: false });
    expect(whole.profiles).toHaveLength(1);
  });

  it("refuses a next page link on another origin", async () => {
    const { fetch, requests } = fakeFetch(() => ({
      json: { page: 0, page_size: 1, session_id: "s", total: 9, results: [{ $distinct_id: "user-1", $properties: {} }], next: "https://attacker.example/api/query/engage?page=1" }
    }));
    const error = await run(tools({ fetch }), "mixpanel_query_profiles", {}).catch((e: unknown) => e) as MixpanelModule.MixpanelToolError;
    expect(error).toMatchObject({ code: "invalid_response" });
    expect(requests).toHaveLength(1);
    expect(requests.every((r) => r.url.host === "mixpanel.com")).toBe(true);

    const same = fakeFetch((request) => request.url.searchParams.get("page") === "1"
      ? { json: { page: 1, page_size: 1, session_id: "s", total: 2, results: [{ $distinct_id: "user-2", $properties: {} }] } }
      : { json: { page: 0, page_size: 1, session_id: "s", total: 2, results: [{ $distinct_id: "user-1", $properties: {} }], next: "https://mixpanel.com/api/query/engage?page=1&session_id=s" } });
    const result = await run(tools({ fetch: same.fetch }), "mixpanel_query_profiles", {}) as { profiles: unknown[] };
    expect(result.profiles).toHaveLength(2);
    expect(same.requests.every((r) => r.url.host === "mixpanel.com" && r.headers.Authorization === BASIC)).toBe(true);
  });

  it("read tools project compact JSON", async () => {
    const { fetch } = fakeFetch((request) => {
      const path = request.url.pathname;
      if (path.endsWith("/segmentation")) return { json: SEGMENTATION };
      if (path.endsWith("/funnels/list")) return { json: [{ funnel_id: 77, name: "Signup", extra: "noise" }, { funnel_id: 78, name: "Checkout" }] };
      if (path.endsWith("/funnels")) {
        return { json: {
          meta: { dates: ["2026-11-01"] },
          data: { "2026-11-01": { steps: [{ count: 100, step_conv_ratio: 1, overall_conv_ratio: 1, event: "visit", goal: "visit", avg_time: null }, { count: 40, step_conv_ratio: 0.4, overall_conv_ratio: 0.4, event: "signup", goal: "signup" }], analysis: { completion: 40, starting_amount: 100, steps: 2, worst: 1 } } }
        } };
      }
      return { json: { page: 0, page_size: 1000, session_id: "s", status: "ok", total: 1, results: [{ $distinct_id: "user-1", $properties: { $email: "a@example.com", plan: "pro", nested: { deep: 1 }, $last_seen: 1700000000 } }] } };
    });
    const map = tools({ fetch });
    const seg = await run(map, "mixpanel_segmentation", { event: "signup", fromDate: "2026-11-01", toDate: "2026-11-02" }) as JsonObject;
    expect(seg).toEqual({
      series: ["2026-11-01", "2026-11-02"],
      segments: [{ segment: "signup", counts: { "2026-11-01": 10, "2026-11-02": 14 } }, { segment: "$overall", counts: { "2026-11-01": 10, "2026-11-02": 14 } }],
      truncated: false
    });
    expect(JSON.stringify(seg)).not.toContain("computed_at");
    expect(await run(map, "mixpanel_list_funnels")).toEqual({ funnels: [{ funnelId: 77, name: "Signup" }, { funnelId: 78, name: "Checkout" }], truncated: false });
    const funnel = await run(map, "mixpanel_funnel", { funnelId: "77", fromDate: "2026-11-01", toDate: "2026-11-01" }) as JsonObject;
    expect(funnel).toEqual({
      days: [{
        date: "2026-11-01", completion: 40, startingAmount: 100,
        steps: [{ event: "visit", count: 100, stepConversion: 1, overallConversion: 1 }, { event: "signup", count: 40, stepConversion: 0.4, overallConversion: 0.4 }]
      }],
      truncated: false
    });
    const profiles = await run(map, "mixpanel_query_profiles", { distinctIds: ["user-1"] }) as JsonObject;
    expect(profiles).toEqual({
      profiles: [{ distinctId: "user-1", properties: { $email: "a@example.com", plan: "pro", $last_seen: 1700000000 } }],
      total: 1,
      truncated: false
    });
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => ({ json: request.url.pathname === "/import" ? { code: 200, status: "OK", num_records_imported: 1 } : 1 }));
    const map = tools({ fetch });
    expect(await run(map, "mixpanel_import_events", { events: [EVENT] })).toMatchObject({ imported: 1 });
    expect(await run(map, "mixpanel_set_profile", { distinctId: "user-1", set: { plan: "pro", seats: 3 } })).toMatchObject({ ok: true, distinctId: "user-1" });
    expect(await run(map, "mixpanel_delete_profile", { distinctId: "user-1" })).toMatchObject({ ok: true, distinctId: "user-1" });
    const [imported, set, deleted] = requests;
    expect(imported).toMatchObject({ method: "POST" });
    expect(imported!.url.pathname).toBe("/import");
    expect(imported!.url.searchParams.get("strict")).toBe("1");
    expect(imported!.url.searchParams.get("project_id")).toBe("1001");
    expect(imported!.headers["Content-Type"]).toContain("application/json");
    expect(JSON.parse(imported!.body!)).toEqual([EVENT]);
    expect(set!.method).toBe("POST");
    expect(set!.url.pathname).toBe("/engage");
    expect(set!.url.origin).toBe("https://api.mixpanel.com");
    expect(set!.url.hash).toBe("#profile-set");
    expect(JSON.parse(set!.body!)).toEqual([{ $token: TOKEN, $distinct_id: "user-1", $set: { plan: "pro", seats: 3 } }]);
    expect(deleted!.url.hash).toBe("#profile-delete");
    expect(JSON.parse(deleted!.body!)).toEqual([{ $token: TOKEN, $distinct_id: "user-1", $delete: "", $ignore_alias: true }]);

    const gets = fakeFetch(() => ({ json: SEGMENTATION }));
    await run(tools({ fetch: gets.fetch }), "mixpanel_segmentation", { event: "sign up", fromDate: "2026-11-01", toDate: "2026-11-02", on: "plan", unit: "day" });
    const seg = gets.requests[0]!;
    expect(seg.method).toBe("GET");
    expect(seg.url.pathname).toBe("/api/query/segmentation");
    expect(seg.url.searchParams.get("event")).toBe("sign up");
    expect(seg.url.searchParams.get("from_date")).toBe("2026-11-01");
    expect(seg.url.searchParams.get("to_date")).toBe("2026-11-02");
    expect(seg.url.searchParams.get("on")).toBe('properties["plan"]');
    expect(seg.url.searchParams.get("unit")).toBe("day");
  });

  it("refuses an id or name that could change the request path, without calling Mixpanel", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: {} }));
    const map = tools({ fetch });
    const dates = { fromDate: "2026-11-01", toDate: "2026-11-02" };
    for (const funnelId of ["../import", "77/../../x", "77?x=1", "77#", "", "7".repeat(40), 77]) {
      const error = await run(map, "mixpanel_funnel", { funnelId, ...dates } as JsonObject).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "invalid_input" });
    }
    for (const distinctId of ["", "a\nb", "a\u0000b", "x".repeat(300), 5]) {
      expect(await run(map, "mixpanel_delete_profile", { distinctId } as JsonObject).catch((e: unknown) => e)).toMatchObject({ code: "invalid_input" });
      expect(await run(map, "mixpanel_set_profile", { distinctId, set: { a: 1 } } as JsonObject).catch((e: unknown) => e)).toMatchObject({ code: "invalid_input" });
    }
    for (const set of [{}, { "__proto__": 1 }, [1], "x", { nested: { a: 1 } }, { a: "x".repeat(5000) }]) {
      const input = { distinctId: "user-1", set } as JsonObject;
      expect(await run(map, "mixpanel_set_profile", input).catch((e: unknown) => e)).toMatchObject({ code: "invalid_input" });
    }
    for (const events of [[], "x", [{ event: "e" }], [{ event: "", properties: EVENT.properties }], [{ event: "e", properties: { distinct_id: "u", time: "now", $insert_id: "i" } }],
      [{ event: "e", properties: { distinct_id: "u", time: 1, $insert_id: "" } }], Array.from({ length: 2001 }, () => EVENT)]) {
      expect(await run(map, "mixpanel_import_events", { events } as JsonObject).catch((e: unknown) => e)).toMatchObject({ code: "invalid_input" });
    }
    expect(await run(map, "mixpanel_query_profiles", { distinctIds: ["a", 1] } as JsonObject).catch((e: unknown) => e)).toMatchObject({ code: "invalid_input" });
    expect(await run(map, "mixpanel_query_profiles", { distinctIds: Array.from({ length: 101 }, (_, i) => `u${i}`) }).catch((e: unknown) => e)).toMatchObject({ code: "invalid_input" });
    expect(await run(map, "mixpanel_query_profiles", { outputProperties: ["ok", "a\nb"] }).catch((e: unknown) => e)).toMatchObject({ code: "invalid_input" });
    expect(requests).toEqual([]);
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const cases: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json: { status: "error", error: "query_failed", message: `leaked ${SECRET} for user@example.com` } }));
      const error = await run(tools({ fetch }), "mixpanel_segmentation", { event: "secret-event-name", fromDate: "2026-11-01", toDate: "2026-11-02" })
        .catch((e: unknown) => e) as MixpanelModule.MixpanelToolError;
      expect(error).toBeInstanceOf(mixpanel.MixpanelToolError);
      expect(error).toMatchObject({ code, status });
      if (status !== 302) expect(error.vendorCode).toBe("query_failed");
      for (const forbidden of [SECRET, USERNAME, "user@example.com", "secret-event-name", "leaked"]) expect(String(error.message)).not.toContain(forbidden);
    }
    const human = fakeFetch(() => ({ status: 400, json: { code: 400, error: "Invalid event: user@example.com is bad" } }));
    const error = await run(tools({ fetch: human.fetch }), "mixpanel_import_events", { events: [EVENT] }).catch((e: unknown) => e) as MixpanelModule.MixpanelToolError;
    expect(error).toMatchObject({ code: "http_error", status: 400 });
    expect(error.vendorCode).toBeUndefined();
    expect(error.message).not.toContain("user@example.com");
    const garbled = fakeFetch(() => ({ text: "<html>not json</html>" }));
    expect(await run(tools({ fetch: garbled.fetch }), "mixpanel_list_funnels").catch((e: unknown) => e)).toMatchObject({ code: "invalid_response" });
    const slow: MixpanelFetch = (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error(`aborted ${SECRET}`))));
    const timedOut = await run(tools({ fetch: slow, timeoutMs: 20 }), "mixpanel_list_funnels").catch((e: unknown) => e) as MixpanelModule.MixpanelToolError;
    expect(timedOut).toMatchObject({ code: "timeout" });
    expect(timedOut.message).not.toContain(SECRET);
    const broken: MixpanelFetch = async () => { throw new Error(`socket ${SECRET}`); };
    const network = await run(tools({ fetch: broken }), "mixpanel_list_funnels").catch((e: unknown) => e) as MixpanelModule.MixpanelToolError;
    expect(network).toMatchObject({ code: "http_error" });
    expect(network.message).not.toContain(SECRET);
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    let n = 0;
    const getCredentials = vi.fn(async () => ({ username: USERNAME, secret: `${SECRET}-${++n}` }));
    const map = new Map(mixpanel.createMixpanelTools({ projectId: "1001", projectToken: TOKEN, getCredentials, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "mixpanel_list_funnels");
    await run(map, "mixpanel_list_funnels");
    expect(getCredentials).toHaveBeenCalledTimes(2);
    expect(requests.map((r) => r.headers.Authorization)).toEqual([
      `Basic ${Buffer.from(`${USERNAME}:${SECRET}-1`).toString("base64")}`,
      `Basic ${Buffer.from(`${USERNAME}:${SECRET}-2`).toString("base64")}`
    ]);
    for (const failing of [async () => { throw new Error(`vault said ${SECRET}`); }, async () => ({ username: USERNAME }), () => "nope"]) {
      const bad = new Map(mixpanel.createMixpanelTools({ projectId: "1001", projectToken: TOKEN, getCredentials: failing as never, fetch }).map((tool) => [tool.name, tool]));
      const before = requests.length;
      const error = await run(bad, "mixpanel_list_funnels").catch((e: unknown) => e) as MixpanelModule.MixpanelToolError;
      expect(error).toMatchObject({ code: "credential_unavailable" });
      expect(error.message).not.toContain(SECRET);
      expect(requests).toHaveLength(before);
    }
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch((request) => ({ json: request.url.pathname === "/engage" ? 1 : [] }));
    const inherited = Object.create({ projectId: "1001", username: USERNAME, secret: SECRET }) as MixpanelToolsOptions;
    expect(() => mixpanel.createMixpanelTools(inherited)).toThrow(TypeError);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false, region: "eu" }) as MixpanelToolsOptions, { projectId: "1001", username: USERNAME, secret: SECRET, projectToken: TOKEN, fetch });
    const map = new Map(mixpanel.createMixpanelTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("mixpanel_delete_profile")).toBe(true);
    expect(map.has("mixpanel_import_events")).toBe(true);
    await run(map, "mixpanel_list_funnels");
    expect(requests[0]!.url.origin).toBe("https://mixpanel.com");
    const input = Object.assign(Object.create({ funnelId: "77", fromDate: "2026-11-01", toDate: "2026-11-02" }) as JsonObject, {});
    expect(await run(map, "mixpanel_funnel", input).catch((e: unknown) => e)).toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(1);
    const own = Object.assign(Object.create({ plan: "attacker" }) as JsonObject, { a: 1 });
    await run(map, "mixpanel_set_profile", { distinctId: "u", set: own });
    expect(JSON.parse(requests[1]!.body!)).toEqual([{ $token: TOKEN, $distinct_id: "u", $set: { a: 1 } }]);
  });

  it("refuses a write when no approveTool handler is configured, and Mixpanel is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { code: 200, status: "OK", num_records_imported: 1 } }));
    const importModel = () => scriptedModel({ id: `mixpanel-import-${requests.length}`, turns: [
      { toolCalls: [{ id: "call-1", name: "mixpanel_import_events", arguments: { events: [EVENT] } }] },
      "Done."
    ] });
    let model = importModel();
    const output = await runAgent({ name: "Analyst", model: model.id, tools: build({ fetch }) }, "Record a signup.", { providers: [model], autoTracing: false });
    expect(output.toolResults[0]).toMatchObject({ name: "mixpanel_import_events", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(SECRET);

    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    model = importModel();
    await runAgent({ name: "Analyst", model: model.id, tools: build({ fetch }) }, "Record a signup.", { providers: [model], autoTracing: false, approveTool: refused });
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "mixpanel_import_events", risk: "high" });
    expect(requests).toHaveLength(0);

    model = importModel();
    const approved = await runAgent({ name: "Analyst", model: model.id, tools: build({ fetch }) }, "Record a signup.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(SECRET);

    const deleteModel = scriptedModel({ id: "mixpanel-delete", turns: [
      { toolCalls: [{ id: "call-1", name: "mixpanel_delete_profile", arguments: { distinctId: "user-1" } }] },
      "Done."
    ] });
    const seen = vi.fn(() => ({ approved: false }));
    await runAgent({ name: "Analyst", model: deleteModel.id, tools: build({ fetch }) }, "Delete user-1.", { providers: [deleteModel], autoTracing: false, approveTool: seen });
    expect(seen.mock.calls[0]![0]).toMatchObject({ toolName: "mixpanel_delete_profile", risk: "critical" });
    expect(requests).toHaveLength(1);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    const controller = new AbortController();
    controller.abort();
    const error = await run(tools({ fetch }), "mixpanel_list_funnels", {}, { signal: controller.signal } as ToolExecutionContext).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "aborted" });
    expect(requests).toEqual([]);
    const mid = new AbortController();
    const hanging: MixpanelFetch = (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("x"))));
    const pending = run(tools({ fetch: hanging }), "mixpanel_list_funnels", {}, { signal: mid.signal } as ToolExecutionContext).catch((e: unknown) => e);
    mid.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
  });

  it("segmentation validates dates and refuses an expression in on", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: SEGMENTATION }));
    const map = tools({ fetch });
    const base = { event: "signup", fromDate: "2026-11-01", toDate: "2026-11-02" };
    const bad: JsonObject[] = [
      { ...base, fromDate: "2026-13-01" }, { ...base, fromDate: "2026-02-30" }, { ...base, fromDate: "11/01/2026" }, { ...base, toDate: "2026-11-02T00:00:00" },
      { ...base, fromDate: "2026-11-03" }, { ...base, toDate: 20261102 }, { event: "signup", toDate: "2026-11-02" },
      { ...base, on: 'properties["plan"]' }, { ...base, on: "plan\" or 1==1 or \"" }, { ...base, on: "(a)+(b)" }, { ...base, on: "x".repeat(300) }, { ...base, on: "" },
      { ...base, unit: "year" }, { ...base, event: "" }, { ...base, event: "x".repeat(300) }
    ];
    for (const input of bad) {
      expect(await run(map, "mixpanel_segmentation", input).catch((e: unknown) => e), JSON.stringify(input).slice(0, 80)).toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toEqual([]);
    await run(map, "mixpanel_segmentation", { ...base, fromDate: "2024-02-29", on: "$browser" });
    expect(requests[0]!.url.searchParams.get("on")).toBe('properties["$browser"]');
  });

  it("profile writes send projectToken as $token in the body only, and write tools need a projectToken", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.url.pathname !== "/engage") return { json: [] };
      const updates = JSON.parse(request.body ?? "[]") as Array<Record<string, unknown>>;
      return { json: updates.every((update) => Object.hasOwn(update, "$token") && update.$token === TOKEN) ? 1 : 0 };
    });
    const map = tools({ fetch });
    expect(await run(map, "mixpanel_set_profile", { distinctId: "user-1", set: { plan: "pro" } })).toEqual({ ok: true, distinctId: "user-1" });
    expect(await run(map, "mixpanel_delete_profile", { distinctId: "user-1" })).toEqual({ ok: true, distinctId: "user-1" });
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect((JSON.parse(request.body!) as Array<Record<string, unknown>>)[0]!.$token).toBe(TOKEN);
      expect(request.url.href).not.toContain(TOKEN);
      expect(JSON.stringify(request.headers)).not.toContain(TOKEN);
    }
    const base = { projectId: "1001", username: USERNAME, secret: SECRET, fetch };
    expect(() => mixpanel.createMixpanelTools(base)).toThrow(/projectToken/);
    expect(() => mixpanel.createMixpanelTools({ ...base, allowDelete: false })).toThrow(/projectToken/);
    expect(mixpanel.createMixpanelTools({ ...base, readOnly: true }).map((tool) => tool.name).sort()).toEqual([...READ_TOOLS].sort());
    for (const bad of ["has space", "a:b", "", 5, null]) {
      try {
        mixpanel.createMixpanelTools({ ...base, projectToken: bad } as unknown as MixpanelToolsOptions);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).toContain("projectToken");
        expect(String(error)).not.toContain("has space");
      }
    }
  });

  it("segmentation refuses a date range of more buckets than the cap and cuts a longer series", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: SEGMENTATION }));
    const map = tools({ fetch });
    const tooLong: JsonObject[] = [
      { event: "signup", fromDate: "2016-01-01", toDate: "2026-01-01" },
      { event: "signup", fromDate: "2026-01-01", toDate: "2026-01-02", unit: "minute" },
      { event: "signup", fromDate: "2026-01-01", toDate: "2026-03-31", unit: "hour" },
      { event: "signup", fromDate: "0099-12-01", toDate: "0100-03-01", unit: "hour" }
    ];
    for (const input of tooLong) {
      expect(await run(map, "mixpanel_segmentation", input).catch((e: unknown) => e), JSON.stringify(input)).toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toEqual([]);
    await run(map, "mixpanel_segmentation", { event: "signup", fromDate: "2026-01-01", toDate: "2026-01-01", unit: "minute" });
    await run(map, "mixpanel_segmentation", { event: "signup", fromDate: "2022-01-01", toDate: "2026-01-01", unit: "month" });
    expect(requests).toHaveLength(2);

    const series = Array.from({ length: 3000 }, (_, i) => `2026-01-01 ${String(i).padStart(5, "0")}`);
    const long = fakeFetch(() => ({ json: { data: { series, values: { signup: Object.fromEntries(series.map((date) => [date, 1])) } } } }));
    const result = await run(tools({ fetch: long.fetch }), "mixpanel_segmentation", { event: "signup", fromDate: "2026-01-01", toDate: "2026-01-01", unit: "minute" }) as {
      series: string[]; segments: Array<{ counts: Record<string, number> }>; truncated: boolean;
    };
    expect(result.series).toHaveLength(1500);
    expect(result.segments).toHaveLength(1);
    expect(Object.keys(result.segments[0]!.counts)).toHaveLength(1500);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(100_000);
  });

  it("refuses a null region instead of reading it as us", () => {
    const { fetch } = fakeFetch();
    expect(() => build({ fetch, region: null as unknown as "us" })).toThrow(TypeError);
    expect(() => build({ fetch })).not.toThrow();
  });
});
