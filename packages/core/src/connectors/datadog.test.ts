import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as DatadogModule from "./datadog.js";
import type { DatadogFetch, DatadogToolName, DatadogToolsOptions } from "./datadog.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let datadog: typeof DatadogModule;
beforeEach(async () => {
  datadog ??= await import("./datadog.js");
});

const API_KEY = "fixture-datadog-api";
const APP_KEY = "fixture-datadog-app";
const DOWNTIME_ID = "0a1b2c3d-4e5f-6789-abcd-ef0123456789";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly redirect: string | undefined;
  readonly signal: AbortSignal;
}

function fakeFetch(reply: (request: Recorded, count: number) => { status?: number; json?: unknown; text?: string } = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: DatadogFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      redirect: init.redirect,
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request, requests.length);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<DatadogToolsOptions> & { fetch: DatadogFetch }): Map<string, ToolDefinition> {
  return new Map(datadog.createDatadogTools({ apiKey: API_KEY, applicationKey: APP_KEY, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: DatadogToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: DatadogToolName[] = [
  "datadog_search_logs", "datadog_query_metrics", "datadog_list_monitors", "datadog_get_monitor", "datadog_list_incidents"
];
const WRITE_TOOLS: DatadogToolName[] = ["datadog_post_event", "datadog_schedule_downtime"];
const DELETE_TOOLS: DatadogToolName[] = ["datadog_cancel_downtime"];

function logEntry(n: number, extra: Record<string, unknown> = {}) {
  return {
    id: `log-${n}`, type: "log",
    attributes: {
      timestamp: `2026-11-20T10:00:0${n}.000Z`, service: "checkout", host: `web-${n}`, status: "error", message: `boom ${n}`, tags: ["env:prod"],
      attributes: { usr: { email: "ada@example.com" } }, ...extra
    }
  };
}

const MONITOR = {
  id: 1001, name: "High error rate", type: "metric alert", overall_state: "Alert", query: "avg(last_5m):avg:errors{*} > 5",
  tags: ["team:core"], priority: 2, message: "Page the on-call @pagerduty", creator: { email: "ada@example.com" }, options: { thresholds: { critical: 5 } }
};

describe("createDatadogTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => datadog.createDatadogTools({})).toThrow(TypeError);
    expect(() => datadog.createDatadogTools({ apiKey: API_KEY })).toThrow(TypeError);
    expect(() => datadog.createDatadogTools({ applicationKey: APP_KEY })).toThrow(TypeError);
    expect(() => datadog.createDatadogTools({ apiKey: "", applicationKey: APP_KEY })).toThrow(TypeError);
    expect(() => datadog.createDatadogTools({ apiKey: "bad key", applicationKey: APP_KEY })).toThrow(TypeError);
    expect(() => datadog.createDatadogTools(undefined as unknown as DatadogToolsOptions)).toThrow(TypeError);
    for (const options of [
      { apiKey: API_KEY, applicationKey: APP_KEY, maxResults: 100_000 },
      { apiKey: API_KEY, applicationKey: APP_KEY, getCredentials: async () => ({ apiKey: API_KEY, applicationKey: APP_KEY }) },
      { apiKey: `${API_KEY} x`, applicationKey: APP_KEY }
    ]) {
      try {
        datadog.createDatadogTools(options as DatadogToolsOptions);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(API_KEY);
        expect(String(error)).not.toContain(APP_KEY);
      }
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    const base = { apiKey: API_KEY, applicationKey: APP_KEY };
    for (const name of ["readOnly", "allowDelete", "includeAttributes"] as const) {
      for (const value of ["false", "true", 0, 1, null, {}]) {
        expect(() => datadog.createDatadogTools({ ...base, [name]: value } as unknown as DatadogToolsOptions), `${name}=${String(value)}`).toThrow(TypeError);
      }
      expect(() => datadog.createDatadogTools({ ...base, [name]: true })).not.toThrow();
      expect(() => datadog.createDatadogTools({ ...base, [name]: false })).not.toThrow();
    }
    for (const timeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, "30", null]) {
      expect(() => datadog.createDatadogTools({ ...base, timeoutMs } as unknown as DatadogToolsOptions), String(timeoutMs)).toThrow(TypeError);
    }
    expect(() => datadog.createDatadogTools({ ...base, timeoutMs: 1 })).not.toThrow();
    expect(() => datadog.createDatadogTools({ ...base, timeoutMs: 2_147_483_647 })).not.toThrow();
    for (const maxResults of [0, 1.5, datadog.DATADOG_MAX_RESULTS + 1, "5"]) {
      expect(() => datadog.createDatadogTools({ ...base, maxResults } as unknown as DatadogToolsOptions), String(maxResults)).toThrow(TypeError);
    }
    expect(() => datadog.createDatadogTools({ ...base, maxResults: datadog.DATADOG_MAX_RESULTS })).not.toThrow();
    expect(datadog.DATADOG_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [], meta: {} } }));
    const inherited = Object.create({ apiKey: API_KEY, applicationKey: APP_KEY }) as DatadogToolsOptions;
    expect(() => datadog.createDatadogTools(inherited)).toThrow(TypeError);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false, site: "ddog-gov.com", includeAttributes: true }) as DatadogToolsOptions, {
      apiKey: API_KEY, applicationKey: APP_KEY, fetch
    });
    const map = new Map(datadog.createDatadogTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("datadog_post_event")).toBe(true);
    expect(map.has("datadog_cancel_downtime")).toBe(true);
    await run(map, "datadog_list_incidents");
    expect(requests[0]!.url.origin).toBe("https://api.datadoghq.com");
    const input = Object.assign(Object.create({ query: "status:error", from: "now-15m", to: "now", limit: 1 }) as JsonObject, {});
    await expect(run(map, "datadog_search_logs", input)).rejects.toMatchObject({ code: "invalid_input" });
    await run(map, "datadog_search_logs", Object.assign(Object.create({ query: "x" }) as JsonObject, { query: "status:error", from: "now-15m", to: "now" }));
    expect((requests[1]!.body as { filter: { query: string } }).filter.query).toBe("status:error");
    expect(requests).toHaveLength(2);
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
      expect(annotations.dataClasses, name).toEqual(expect.any(Array));
      expect(annotations.auth, name).toEqual([
        expect.objectContaining({ type: "apiKey", location: "header", name: "DD-API-KEY" }),
        expect.objectContaining({ type: "apiKey", location: "header", name: "DD-APPLICATION-KEY" })
      ]);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true });
      expect(annotations.readOnly, name).toBeUndefined();
      expect(annotations.approval, name).toBeUndefined();
      expect(["high", "critical"], name).toContain(annotations.risk);
    }
    expect(map.get("datadog_post_event")!.annotations!.risk).toBe("high");
    expect(map.get("datadog_schedule_downtime")!.annotations!.risk).toBe("critical");
    expect(map.get("datadog_cancel_downtime")!.annotations!.risk).toBe("critical");
  });
});

describe("requests", () => {
  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: 1001, name: "m" } }));
    const result = await run(tools({ fetch }), "datadog_get_monitor", { monitorId: "1001" });
    const request = requests[0]!;
    expect(request.method).toBe("GET");
    expect(request.url.href).toBe("https://api.datadoghq.com/api/v1/monitor/1001");
    expect(request.headers["DD-API-KEY"]).toBe(API_KEY);
    expect(request.headers["DD-APPLICATION-KEY"]).toBe(APP_KEY);
    expect(request.redirect).toBe("manual");
    expect(request.url.href).not.toContain(API_KEY);
    expect(request.url.href).not.toContain(APP_KEY);
    expect(JSON.stringify(result)).not.toContain(API_KEY);
    expect(JSON.stringify(result)).not.toContain(APP_KEY);
    expect(Object.values(request.headers).filter((value) => value.includes(API_KEY) || value.includes(APP_KEY))).toHaveLength(2);
  });

  it("sends both keys only in DD-API-KEY and DD-APPLICATION-KEY to the pinned site, and refuses a site outside the allowlist", async () => {
    for (const site of ["datadoghq.com", "us3.datadoghq.com", "us5.datadoghq.com", "datadoghq.eu", "ap1.datadoghq.com", "ddog-gov.com"]) {
      const { fetch, requests } = fakeFetch(() => ({ json: { id: 1 } }));
      const map = new Map(datadog.createDatadogTools({ getCredentials: () => ({ apiKey: API_KEY, applicationKey: APP_KEY }), site, fetch } as DatadogToolsOptions)
        .map((tool) => [tool.name, tool]));
      await run(map, "datadog_get_monitor", { monitorId: "7" });
      expect(requests[0]!.url.origin).toBe(`https://api.${site}`);
      expect(requests[0]!.headers["DD-API-KEY"]).toBe(API_KEY);
      expect(requests[0]!.headers["DD-APPLICATION-KEY"]).toBe(APP_KEY);
    }
    for (const site of ["evil.example", "datadoghq.com.evil.example", "api.datadoghq.com", "datadoghq.com/", "", "DATADOGHQ.COM", "localhost:8080", 1, null]) {
      expect(() => datadog.createDatadogTools({ apiKey: API_KEY, applicationKey: APP_KEY, site } as unknown as DatadogToolsOptions), String(site)).toThrow(TypeError);
    }
    try {
      datadog.createDatadogTools({ apiKey: API_KEY, applicationKey: APP_KEY, site: `evil.example/${API_KEY}` });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain(API_KEY);
    }
  });

  it("refuses options with a key in both forms or neither, and a getCredentials result missing either key, without echoing a key", async () => {
    expect(() => datadog.createDatadogTools({ apiKey: API_KEY, getCredentials: () => ({ apiKey: API_KEY, applicationKey: APP_KEY }) })).toThrow(TypeError);
    expect(() => datadog.createDatadogTools({ applicationKey: APP_KEY, getCredentials: () => ({ apiKey: API_KEY, applicationKey: APP_KEY }) })).toThrow(TypeError);
    expect(() => datadog.createDatadogTools({ site: "datadoghq.eu" })).toThrow(TypeError);
    expect(() => datadog.createDatadogTools({ getCredentials: "nope" } as unknown as DatadogToolsOptions)).toThrow(TypeError);
    const { fetch, requests } = fakeFetch();
    for (const credentials of [{ apiKey: API_KEY }, { applicationKey: APP_KEY }, { apiKey: "", applicationKey: APP_KEY }, { apiKey: API_KEY, applicationKey: "has space" }, {}, null, "string"]) {
      const map = new Map(datadog.createDatadogTools({ getCredentials: (() => credentials) as never, fetch }).map((tool) => [tool.name, tool]));
      const error = await run(map, "datadog_list_incidents").catch((e: unknown) => e) as DatadogModule.DatadogToolError;
      expect(error).toBeInstanceOf(datadog.DatadogToolError);
      expect(error.code).toBe("credential_unavailable");
      expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain(API_KEY);
      expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain(APP_KEY);
    }
    expect(requests).toHaveLength(0);
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [] } }));
    let n = 0;
    const map = new Map(datadog.createDatadogTools({
      getCredentials: async () => { n += 1; return { apiKey: `fixture-api-${n}`, applicationKey: `fixture-app-${n}` }; }, fetch
    }).map((tool) => [tool.name, tool]));
    await run(map, "datadog_list_incidents");
    await run(map, "datadog_list_incidents");
    expect(requests.map((r) => [r.headers["DD-API-KEY"], r.headers["DD-APPLICATION-KEY"]])).toEqual([
      ["fixture-api-1", "fixture-app-1"], ["fixture-api-2", "fixture-app-2"]
    ]);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    const aborted = { signal: AbortSignal.abort() } as unknown as ToolExecutionContext;
    await expect(run(tools({ fetch }), "datadog_list_incidents", {}, aborted)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    const controller = new AbortController();
    const hang: DatadogFetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: hang }), "datadog_list_incidents", {}, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
  });

  it("ignores a context signal that is not an AbortSignal and runs the call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [], meta: {} } }));
    const odd = { signal: { aborted: false } } as unknown as ToolExecutionContext;
    await expect(run(tools({ fetch }), "datadog_list_incidents", {}, odd)).resolves.toEqual({ incidents: [], truncated: false });
    expect(requests).toHaveLength(1);
  });
});

describe("read tools", () => {
  it("search_logs drops attributes unless includeAttributes is true, and follows meta.page.after", async () => {
    const reply = (request: Recorded) => {
      const cursor = (request.body as { page: { cursor?: string } }).page.cursor;
      return cursor === undefined
        ? { json: { data: [logEntry(1), logEntry(2)], meta: { page: { after: "cursor-2" } } } }
        : { json: { data: [logEntry(3)], meta: { page: {} } } };
    };
    const input = { query: "service:checkout status:error", from: "now-15m", to: "now" };
    const plain = fakeFetch(reply);
    const without = await run(tools({ fetch: plain.fetch }), "datadog_search_logs", input) as { logs: JsonObject[]; truncated: boolean };
    expect(plain.requests).toHaveLength(2);
    expect(plain.requests[0]!.method).toBe("POST");
    expect(plain.requests[0]!.url.pathname).toBe("/api/v2/logs/events/search");
    expect(plain.requests[0]!.body).toEqual({ filter: { query: "service:checkout status:error", from: "now-15m", to: "now" }, page: { limit: 25 }, sort: "-timestamp" });
    expect((plain.requests[1]!.body as { page: JsonObject }).page.cursor).toBe("cursor-2");
    expect(without.truncated).toBe(false);
    expect(without.logs.map((log) => log.message)).toEqual(["boom 1", "boom 2", "boom 3"]);
    expect(JSON.stringify(without)).not.toContain("ada@example.com");
    expect(without.logs[0]).toEqual({ timestamp: "2026-11-20T10:00:01.000Z", service: "checkout", host: "web-1", status: "error", message: "boom 1" });

    const full = fakeFetch(reply);
    const withAttributes = await run(tools({ fetch: full.fetch, includeAttributes: true }), "datadog_search_logs", input) as { logs: JsonObject[] };
    expect(withAttributes.logs[0]!.attributes).toEqual({ usr: { email: "ada@example.com" } });
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const endless = fakeFetch((_request, count) => ({ json: { data: [logEntry(1), logEntry(2)], meta: { page: { after: `c${count}` } } } }));
    const input = { query: "status:error", from: "now-1h", to: "now" };
    const byPages = await run(tools({ fetch: endless.fetch, maxPages: 3, maxResults: 100 }), "datadog_search_logs", input) as { logs: unknown[]; truncated: boolean };
    expect(endless.requests).toHaveLength(3);
    expect(byPages.logs).toHaveLength(6);
    expect(byPages.truncated).toBe(true);
    expect((endless.requests[2]!.body as { page: JsonObject }).page.cursor).toBe("c2");

    const capped = fakeFetch((_request, count) => ({ json: { data: [logEntry(1), logEntry(2)], meta: { page: { after: `c${count}` } } } }));
    const byResults = await run(tools({ fetch: capped.fetch, maxResults: 3 }), "datadog_search_logs", input) as { logs: unknown[]; truncated: boolean };
    expect(byResults.logs).toHaveLength(3);
    expect(byResults.truncated).toBe(true);
    expect(capped.requests).toHaveLength(2);
    expect((capped.requests[1]!.body as { page: JsonObject }).page.limit).toBe(1);

    const limited = fakeFetch(() => ({ json: { data: [logEntry(1)], meta: { page: {} } } }));
    const lowered = await run(tools({ fetch: limited.fetch, maxResults: 5 }), "datadog_search_logs", { ...input, limit: 1000 }) as { truncated: boolean };
    expect((limited.requests[0]!.body as { page: JsonObject }).page.limit).toBe(5);
    expect(lowered.truncated).toBe(false);

    const incidents = fakeFetch((request) => {
      const offset = Number(request.url.searchParams.get("page[offset]"));
      return { json: { data: [{ id: `i${offset}`, attributes: { title: "t" } }, { id: `i${offset + 1}`, attributes: { title: "t" } }], meta: { pagination: { next_offset: offset + 2 } } } };
    });
    const listed = await run(tools({ fetch: incidents.fetch, maxResults: 4 }), "datadog_list_incidents") as { incidents: JsonObject[]; truncated: boolean };
    expect(incidents.requests.map((r) => r.url.searchParams.get("page[offset]"))).toEqual(["0", "2"]);
    expect(listed.incidents.map((i) => i.id)).toEqual(["i0", "i1", "i2", "i3"]);
    expect(listed.truncated).toBe(true);

    const monitors = fakeFetch((request) => {
      const page = Number(request.url.searchParams.get("page"));
      return { json: page < 2 ? [MONITOR, { ...MONITOR, id: 1002 }] : [{ ...MONITOR, id: 1003 }] };
    });
    const found = await run(tools({ fetch: monitors.fetch, maxResults: 2 }), "datadog_list_monitors", { name: "error" }) as { monitors: JsonObject[]; truncated: boolean };
    expect(monitors.requests.map((r) => [r.url.searchParams.get("page"), r.url.searchParams.get("page_size")])).toEqual([["0", "2"]]);
    expect(found.monitors).toHaveLength(2);
    expect(found.truncated).toBe(true);
    const all = await run(tools({ fetch: monitors.fetch, maxResults: 2 }), "datadog_list_monitors", {}) as { truncated: boolean };
    expect(all.truncated).toBe(true);
    const everything = fakeFetch(() => ({ json: [MONITOR, { ...MONITOR, id: 1002 }] }));
    const done = await run(tools({ fetch: everything.fetch, maxResults: 3 }), "datadog_list_monitors", {}) as { monitors: unknown[]; truncated: boolean };
    expect(everything.requests).toHaveLength(1);
    expect(done.monitors).toHaveLength(2);
    expect(done.truncated).toBe(false);
  });

  it("refuses a next page link on another origin", async () => {
    const { fetch, requests } = fakeFetch((_request, count) => count === 1
      ? { json: { data: [logEntry(1)], meta: { page: { after: "c1" } }, links: { next: "https://evil.example/api/v2/logs/events?page[cursor]=c1" } } }
      : { json: { data: [logEntry(2)], meta: { page: {} } } });
    const error = await run(tools({ fetch }), "datadog_search_logs", { query: "x", from: "now-15m", to: "now" }).catch((e: unknown) => e) as DatadogModule.DatadogToolError;
    expect(error).toMatchObject({ name: "DatadogToolError", code: "invalid_response" });
    expect(error.message).not.toContain("evil.example");
    expect(requests).toHaveLength(1);
    expect(requests.every((r) => r.url.origin === "https://api.datadoghq.com")).toBe(true);
    const same = fakeFetch((_request, count) => count === 1
      ? { json: { data: [logEntry(1)], meta: { page: { after: "c1" } }, links: { next: "https://api.datadoghq.com/api/v2/logs/events?page[cursor]=c1" } } }
      : { json: { data: [logEntry(2)], meta: { page: {} } } });
    await run(tools({ fetch: same.fetch }), "datadog_search_logs", { query: "x", from: "now-15m", to: "now" });
    expect(same.requests).toHaveLength(2);
  });

  it("read tools project compact JSON", async () => {
    const replies: Record<string, unknown> = {
      "/api/v1/query": {
        status: "ok", query: "avg:errors{*}", series: [{
          metric: "errors", scope: "env:prod", unit: [{ name: "error", short_name: "err" }, null], expression: "avg:errors{*}", display_name: "errors",
          pointlist: [[1700000000000, 1.5], [1700000060000, null]], tag_set: ["env:prod"], interval: 60
        }]
      },
      "/api/v1/monitor": [MONITOR],
      "/api/v1/monitor/1001": MONITOR,
      "/api/v2/incidents": {
        data: [{
          id: "inc-1", type: "incidents", attributes: {
            title: "Checkout down", created: "2026-11-20T09:00:00Z", resolved: null, fields: { state: { type: "dropdown", value: "active" }, severity: { type: "dropdown", value: "SEV-2" } },
            commander: { email: "ada@example.com" }
          }
        }],
        meta: { pagination: { size: 1 } }
      }
    };
    const { fetch, requests } = fakeFetch((request) => ({ json: replies[request.url.pathname] }));
    const map = tools({ fetch });
    expect(await run(map, "datadog_query_metrics", { query: "avg:errors{*}", from: 1700000000, to: 1700003600 })).toEqual({
      series: [{ metric: "errors", scope: "env:prod", unit: "error", points: [[1700000000000, 1.5], [1700000060000, null]], truncated: false }], truncated: false
    });
    expect(requests[0]!.method).toBe("GET");
    expect(Object.fromEntries(requests[0]!.url.searchParams)).toEqual({ query: "avg:errors{*}", from: "1700000000", to: "1700003600" });
    const monitorView = { id: 1001, name: "High error rate", type: "metric alert", overallState: "Alert", query: "avg(last_5m):avg:errors{*} > 5", tags: ["team:core"], priority: 2 };
    expect(await run(map, "datadog_get_monitor", { monitorId: 1001 })).toEqual(monitorView);
    expect(await run(map, "datadog_list_monitors", { name: "error", tags: "team:core", monitorTags: "env:prod" })).toEqual({ monitors: [monitorView], truncated: false });
    expect(Object.fromEntries(requests[2]!.url.searchParams)).toMatchObject({ name: "error", tags: "team:core", monitor_tags: "env:prod", page: "0" });
    expect(await run(map, "datadog_list_incidents")).toEqual({
      incidents: [{ id: "inc-1", title: "Checkout down", state: "active", severity: "SEV-2", created: "2026-11-20T09:00:00Z", resolved: null }], truncated: false
    });
    const text = JSON.stringify([await run(map, "datadog_get_monitor", { monitorId: "1001" })]);
    for (const noise of ["pagerduty", "creator", "thresholds", "ada@example.com"]) expect(text).not.toContain(noise);
  });

  it("caps long fields and the result size, returning whole records only", async () => {
    const long = "m".repeat(50_000);
    const { fetch } = fakeFetch(() => ({ json: { data: Array.from({ length: 200 }, (_v, n) => logEntry(n % 9, { message: long })), meta: { page: {} } } }));
    const result = await run(tools({ fetch, maxResults: 200 }), "datadog_search_logs", { query: "x", from: "now-15m", to: "now" }) as { logs: Array<{ message: string }>; truncated: boolean };
    expect(result.logs.every((log) => log.message.length <= 2000)).toBe(true);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(256_000);
    expect(result.logs.length).toBeLessThan(200);
    expect(result.truncated).toBe(true);
  });
});

describe("write tools", () => {
  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.url.pathname === "/api/v1/events") return { status: 202, json: { status: "ok", event: { id: 5, id_str: "5", title: "Deploy", url: "https://app.datadoghq.com/event/event?id=5" } } };
      if (request.method === "DELETE") return { status: 204, text: "" };
      return { json: { data: { id: DOWNTIME_ID, type: "downtime", attributes: { status: "scheduled", scope: "*", message: "Planned", schedule: { end: "x" } } } } };
    });
    const map = tools({ fetch });
    const posted = await run(map, "datadog_post_event", { title: "Deploy", text: "Finding: 12 errors", alertType: "warning", tags: ["env:prod", "service:checkout"] });
    expect(requests[0]!.method).toBe("POST");
    expect(requests[0]!.url.href).toBe("https://api.datadoghq.com/api/v1/events");
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");
    expect(requests[0]!.body).toEqual({ title: "Deploy", text: "Finding: 12 errors", alert_type: "warning", tags: ["env:prod", "service:checkout"] });
    expect(posted).toMatchObject({ id: "5", title: "Deploy" });

    const end = new Date(Date.now() + 3_600_000).toISOString();
    const scheduled = await run(map, "datadog_schedule_downtime", { monitorId: "1001", end, message: "Planned" });
    expect(requests[1]!.method).toBe("POST");
    expect(requests[1]!.url.pathname).toBe("/api/v2/downtime");
    expect(requests[1]!.body).toEqual({ data: { type: "downtime", attributes: { monitor_identifier: { monitor_id: 1001 }, scope: "*", schedule: { end }, message: "Planned" } } });
    expect(scheduled).toMatchObject({ id: DOWNTIME_ID, status: "scheduled" });

    const canceled = await run(map, "datadog_cancel_downtime", { downtimeId: DOWNTIME_ID });
    expect(requests[2]!.method).toBe("DELETE");
    expect(requests[2]!.url.pathname).toBe(`/api/v2/downtime/${DOWNTIME_ID}`);
    expect(requests[2]!.body).toBeUndefined();
    expect(canceled).toEqual({ canceled: true, downtimeId: DOWNTIME_ID });
  });

  it("refuses write input that is out of range, without calling Datadog", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const soon = new Date(Date.now() + 3_600_000).toISOString();
    const bad: Array<[DatadogToolName, JsonObject]> = [
      ["datadog_post_event", { title: "t", text: "x", alertType: "fatal" }],
      ["datadog_post_event", { title: "t", text: "x", tags: Array.from({ length: 21 }, (_v, n) => `t:${n}`) }],
      ["datadog_post_event", { title: "t", text: "x", tags: ["a".repeat(201)] }],
      ["datadog_post_event", { title: "", text: "x" }],
      ["datadog_post_event", { title: "t" }],
      ["datadog_schedule_downtime", { monitorId: "1001", end: new Date(Date.now() + 8 * 86_400_000).toISOString() }],
      ["datadog_schedule_downtime", { monitorId: "1001", end: new Date(Date.now() - 60_000).toISOString() }],
      ["datadog_schedule_downtime", { monitorId: "1001", end: "tomorrow" }],
      ["datadog_schedule_downtime", { monitorId: "abc", end: soon }],
      ["datadog_schedule_downtime", { end: soon }]
    ];
    for (const [name, input] of bad) await expect(run(map, name, input), `${name} ${JSON.stringify(input).slice(0, 60)}`).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("refuses an id or name that could change the request path, without calling Datadog", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const monitorId of ["../v2/downtime", "1001/../x", "10 01", "", "1001?x=1", "0x10", "1".repeat(21), -1, 1.5, "١٢٣"]) {
      await expect(run(map, "datadog_get_monitor", { monitorId: monitorId as never }), String(monitorId)).rejects.toMatchObject({ name: "DatadogToolError", code: "invalid_input" });
    }
    for (const downtimeId of ["../monitor/1", `${DOWNTIME_ID}/../x`, "not-a-uuid", "", `${DOWNTIME_ID}?x=1`, DOWNTIME_ID.replace("-", "/"), "z".repeat(36), "a".repeat(100_000)]) {
      await expect(run(map, "datadog_cancel_downtime", { downtimeId }), downtimeId.slice(0, 40)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "datadog_search_logs", { query: "x".repeat(1001), from: "now-15m", to: "now" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "datadog_search_logs", { query: "x", from: "yesterday", to: "now" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "datadog_search_logs", { query: "x", from: "now-15m", to: "now; drop" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "datadog_query_metrics", { query: "x".repeat(1001), from: 1, to: 2 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "datadog_query_metrics", { query: "x", from: 5, to: 2 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "datadog_query_metrics", { query: "x", from: "1", to: 2 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "datadog_list_monitors", { name: "x".repeat(1001) })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
    for (const [from, to] of [["now-15m", "now"], ["2026-11-20T10:00:00Z", "2026-11-20T10:30:00.123+01:00"], ["now-1h", "now+5m"], ["now", "now"]]) {
      const ok = fakeFetch(() => ({ json: { data: [], meta: {} } }));
      await run(tools({ fetch: ok.fetch }), "datadog_search_logs", { query: "x", from: from!, to: to! });
      expect(ok.requests, `${from} ${to}`).toHaveLength(1);
    }
  });
});

describe("errors", () => {
  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const cases: Array<[number, string]> = [[400, "http_error"], [401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json: { errors: [`Forbidden: key ${API_KEY} app ${APP_KEY} query service:secret-service`] } }));
      const error = await run(tools({ fetch }), "datadog_search_logs", { query: "service:secret-service", from: "now-15m", to: "now" }).catch((e: unknown) => e) as DatadogModule.DatadogToolError;
      expect(error).toBeInstanceOf(datadog.DatadogToolError);
      expect(error).toMatchObject({ code, status });
      const text = `${String(error)} ${JSON.stringify(error)} ${error.stack ?? ""}`;
      for (const secret of [API_KEY, APP_KEY, "secret-service", "Forbidden:"]) expect(text, `${status} ${secret}`).not.toContain(secret);
      expect(error.message).toBe(`Datadog datadog_search_logs failed: HTTP ${status}.`);
    }
  });

  it("reports a network failure, a getter failure and a response that is not JSON without their messages", async () => {
    const down: DatadogFetch = async (url) => { throw new Error(`connect ECONNREFUSED ${url} ${API_KEY}`); };
    const netError = await run(tools({ fetch: down }), "datadog_list_incidents").catch((e: unknown) => e) as DatadogModule.DatadogToolError;
    expect(netError).toMatchObject({ code: "http_error" });
    expect(`${netError.message}`).not.toContain("ECONNREFUSED");
    expect(netError.message).not.toContain(API_KEY);

    const { fetch, requests } = fakeFetch(() => ({ text: "<html>gateway</html>" }));
    await expect(run(tools({ fetch }), "datadog_list_incidents")).rejects.toMatchObject({ code: "invalid_response" });
    const getter = new Map(datadog.createDatadogTools({ getCredentials: () => { throw new Error(`vault said ${API_KEY}`); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(getter, "datadog_list_incidents").catch((e: unknown) => e) as DatadogModule.DatadogToolError;
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(error.message).not.toContain(API_KEY);
    expect(requests).toHaveLength(1);
  });

  it("times out a request, a getter and a body that ignore the signal", async () => {
    vi.useFakeTimers();
    try {
      const deaf: DatadogFetch = () => new Promise(() => {});
      const fetchPending = run(tools({ fetch: deaf, timeoutMs: 50 }), "datadog_list_incidents").catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await fetchPending).toMatchObject({ code: "timeout" });
      const slowBody: DatadogFetch = async () => ({ status: 200, ok: true, text: () => new Promise<string>(() => {}) });
      const bodyPending = run(tools({ fetch: slowBody, timeoutMs: 50 }), "datadog_list_incidents").catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await bodyPending).toMatchObject({ code: "timeout" });
      const slowKey = new Map(datadog.createDatadogTools({ getCredentials: () => new Promise(() => {}), fetch: deaf, timeoutMs: 50 }).map((tool) => [tool.name, tool]));
      const keyPending = run(slowKey, "datadog_list_incidents").catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await keyPending).toMatchObject({ code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("in a run", () => {
  function eventModel() {
    return scriptedModel({ id: "datadog-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "datadog_post_event", arguments: { title: "Errors in checkout", text: "12 errors in 15 minutes" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Datadog is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 202, json: { event: { id: 5 } } }));
    const model = eventModel();
    const output = await runAgent({ name: "Oncall", model: model.id, tools: datadog.createDatadogTools({ apiKey: API_KEY, applicationKey: APP_KEY, fetch }) }, "Post an event.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "datadog_post_event", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(API_KEY);
    expect(JSON.stringify(output)).not.toContain(APP_KEY);
  });

  it("calls Datadog only once approveTool approves, and asks with the downtime's critical risk", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 202, json: { event: { id: 5, title: "Errors in checkout" } } }));
    const downtime = scriptedModel({ id: "datadog-downtime-model", turns: [
      { toolCalls: [{ id: "call-1", name: "datadog_schedule_downtime", arguments: { monitorId: "1001", end: new Date(Date.now() + 3_600_000).toISOString() } }] },
      "Done."
    ] });
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    const denied = await runAgent({ name: "Oncall", model: downtime.id, tools: datadog.createDatadogTools({ apiKey: API_KEY, applicationKey: APP_KEY, fetch }) }, "Silence it.", {
      providers: [downtime], autoTracing: false, approveTool: refused
    });
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "datadog_schedule_downtime", risk: "critical" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    const model = eventModel();
    const approved = await runAgent({ name: "Oncall", model: model.id, tools: datadog.createDatadogTools({ apiKey: API_KEY, applicationKey: APP_KEY, fetch }) }, "Post an event.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true });
    expect(requests).toHaveLength(1);
  });
});
