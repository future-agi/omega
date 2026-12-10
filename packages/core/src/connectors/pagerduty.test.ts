import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as PagerDutyModule from "./pagerduty.js";
import type { PagerDutyFetch, PagerDutyToolName, PagerDutyToolsOptions } from "./pagerduty.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let pagerduty: typeof PagerDutyModule;
beforeEach(async () => {
  pagerduty ??= await import("./pagerduty.js");
});

const TOKEN = "fixture-pagerduty-token";
const EMAIL = "oncall@example.com";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly rawUrl: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly redirect: string | undefined;
  readonly signal: AbortSignal;
}

interface Reply {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
}

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: PagerDutyFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      rawUrl: url,
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      redirect: init.redirect,
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? (answer.json === undefined ? "" : JSON.stringify(answer.json));
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<PagerDutyToolsOptions> & { fetch: PagerDutyFetch }): Map<string, ToolDefinition> {
  return new Map(pagerduty.createPagerDutyTools({ apiKey: TOKEN, fromEmail: EMAIL, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: PagerDutyToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: PagerDutyToolName[] = [
  "pagerduty_list_incidents", "pagerduty_get_incident", "pagerduty_list_services", "pagerduty_list_oncalls", "pagerduty_list_log_entries"
];
const WRITE_TOOLS: PagerDutyToolName[] = ["pagerduty_create_incident", "pagerduty_update_incident", "pagerduty_add_note"];

const INCIDENT = {
  id: "P1ABC23", incident_number: 42, title: "Disk full", status: "triggered", urgency: "high",
  service: { id: "PSVC001", type: "service_reference", summary: "Checkout", html_url: "https://acme.pagerduty.com/services/PSVC001" },
  created_at: "2026-01-01T00:00:00Z", html_url: "https://acme.pagerduty.com/incidents/P1ABC23",
  assignments: [{ at: "x", assignee: { id: "PUSR1", summary: "Ada Lovelace", email: "ada@example.com", html_url: "u" } }],
  first_trigger_log_entry: { id: "R1" }, teams: [{ id: "PT1" }], alert_counts: { all: 1 }, body: { details: "SECRET-DETAILS" }
};

describe("createPagerDutyTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    // PagerDuty has no delete tool: allowDelete is accepted and changes nothing.
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch }).keys()].some((name) => name.includes("delete"))).toBe(false);
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => pagerduty.createPagerDutyTools({ fromEmail: EMAIL })).toThrow(TypeError);
    expect(() => pagerduty.createPagerDutyTools({ apiKey: TOKEN, getApiKey: () => TOKEN, fromEmail: EMAIL })).toThrow(/exactly one/);
    expect(() => pagerduty.createPagerDutyTools({ apiKey: "", fromEmail: EMAIL })).toThrow(TypeError);
    expect(() => pagerduty.createPagerDutyTools({ apiKey: 42 as unknown as string, fromEmail: EMAIL })).toThrow(TypeError);
    expect(() => pagerduty.createPagerDutyTools({ getApiKey: "nope" as unknown as () => string, fromEmail: EMAIL })).toThrow(TypeError);
    for (const bad of [{ maxResults: 100_000 }, { maxResults: 0 }, { maxPages: 0 }, { region: `${TOKEN}` }, { region: "ap" }]) {
      try {
        pagerduty.createPagerDutyTools({ apiKey: TOKEN, fromEmail: EMAIL, ...bad } as PagerDutyToolsOptions);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(TOKEN);
      }
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    for (const key of ["readOnly", "allowDelete"] as const) {
      for (const bad of ["false", "true", 0, 1, null, {}]) {
        expect(() => pagerduty.createPagerDutyTools({ apiKey: TOKEN, fromEmail: EMAIL, [key]: bad } as unknown as PagerDutyToolsOptions)).toThrow(TypeError);
      }
      expect(() => pagerduty.createPagerDutyTools({ apiKey: TOKEN, fromEmail: EMAIL, [key]: true })).not.toThrow();
      expect(() => pagerduty.createPagerDutyTools({ apiKey: TOKEN, fromEmail: EMAIL, [key]: false })).not.toThrow();
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity, 2_147_483_648, "5", null]) {
      expect(() => pagerduty.createPagerDutyTools({ apiKey: TOKEN, fromEmail: EMAIL, timeoutMs: bad } as unknown as PagerDutyToolsOptions)).toThrow(TypeError);
    }
    expect(() => pagerduty.createPagerDutyTools({ apiKey: TOKEN, fromEmail: EMAIL, timeoutMs: 1 })).not.toThrow();
    expect(() => pagerduty.createPagerDutyTools({ apiKey: TOKEN, fromEmail: EMAIL, timeoutMs: 2_147_483_647 })).not.toThrow();
    expect(pagerduty.PAGERDUTY_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(pagerduty.PAGERDUTY_MAX_RESULTS).toBeGreaterThan(25);
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(map.get(name)!.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(map.get(name)!.annotations?.destructive).toBeUndefined();
      expect(map.get(name)!.annotations?.auth?.length).toBe(1);
      expect(map.get(name)!.annotations?.dataClasses?.length).toBeGreaterThan(0);
    }
    for (const name of WRITE_TOOLS) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(["high", "critical"]).toContain(annotations.risk);
      expect(annotations.approval?.mode).not.toBe("never");
      expect(annotations.readOnly).toBeUndefined();
    }
    expect(map.get("pagerduty_create_incident")!.annotations?.risk).toBe("critical");
    expect(map.get("pagerduty_update_incident")!.annotations?.risk).toBe("high");
    expect(map.get("pagerduty_add_note")!.annotations?.risk).toBe("high");
  });

  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { services: [], more: false } }));
    await run(tools({ fetch }), "pagerduty_list_services");
    await run(tools({ fetch, region: "eu" }), "pagerduty_list_services");
    expect(requests[0]!.headers.Authorization).toBe(`Token token=${TOKEN}`);
    expect(requests[0]!.headers.Accept).toBe("application/vnd.pagerduty+json;version=2");
    expect(requests[0]!.url.origin).toBe("https://api.pagerduty.com");
    expect(requests[0]!.url.pathname).toBe("/services");
    expect(requests[1]!.url.origin).toBe("https://api.eu.pagerduty.com");
    for (const request of requests) {
      expect(request.rawUrl).not.toContain(TOKEN);
      expect(Object.entries(request.headers).filter(([, value]) => value.includes(TOKEN)).map(([key]) => key)).toEqual(["Authorization"]);
      expect(request.redirect).toBe("manual");
      expect(request.method).toBe("GET");
      expect(request.headers.From).toBeUndefined();
    }
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const record = (n: number) => ({ id: `PS${n}`, name: `s${n}`, status: "active" });
    const pages = (request: Recorded) => {
      const offset = Number(request.url.searchParams.get("offset") ?? "0");
      return { json: { services: [record(offset + 1), record(offset + 2)], offset, limit: 2, more: true } };
    };
    const capped = fakeFetch(pages);
    const byPages = await run(tools({ fetch: capped.fetch, maxPages: 2 }), "pagerduty_list_services") as { items: unknown[]; truncated: boolean };
    expect(capped.requests).toHaveLength(2);
    expect(capped.requests.map((r) => r.url.searchParams.get("offset"))).toEqual(["0", "2"]);
    expect(byPages.items).toHaveLength(4);
    expect(byPages.truncated).toBe(true);

    const few = fakeFetch(pages);
    const limited = await run(tools({ fetch: few.fetch, maxResults: 3 }), "pagerduty_list_services") as { items: unknown[]; truncated: boolean };
    expect(limited.items).toHaveLength(3);
    expect(limited.truncated).toBe(true);
    expect(few.requests).toHaveLength(2);

    const last = fakeFetch((request) => request.url.searchParams.get("offset") === "2"
      ? { json: { services: [record(3)], offset: 2, limit: 2, more: false } }
      : { json: { services: [record(1), record(2)], offset: 0, limit: 2, more: true } });
    const whole = await run(tools({ fetch: last.fetch }), "pagerduty_list_services") as { items: unknown[]; truncated: boolean };
    expect(last.requests).toHaveLength(2);
    expect(whole.items).toHaveLength(3);
    expect(whole.truncated).toBe(false);
    expect(last.requests[1]!.headers.Authorization).toBe(`Token token=${TOKEN}`);

    const empty = fakeFetch(() => ({ json: { services: [], more: true } }));
    const stuck = await run(tools({ fetch: empty.fetch }), "pagerduty_list_services") as { items: unknown[] };
    expect(stuck.items).toEqual([]);
    expect(empty.requests).toHaveLength(1);
  });

  it("refuses a next page link on another origin", async () => {
    const { fetch, requests } = fakeFetch(() => ({
      json: { services: [{ id: "PS1", name: "s" }], more: true, next: "https://evil.example/services?offset=1", next_cursor: "https://evil.example/x" }
    }));
    const result = await run(tools({ fetch, maxPages: 3 }), "pagerduty_list_services") as { items: unknown[] };
    expect(result.items).toHaveLength(3);
    // The API's link is never followed: every request stays on the pinned origin and builds its own offset.
    expect(requests).toHaveLength(3);
    expect(requests.every((r) => r.url.origin === "https://api.pagerduty.com")).toBe(true);
    expect(requests.map((r) => r.url.searchParams.get("offset"))).toEqual(["0", "1", "2"]);
  });

  it("read tools project compact JSON", async () => {
    const { fetch } = fakeFetch((request) => {
      const path = request.url.pathname;
      if (path === "/incidents") return { json: { incidents: [INCIDENT], more: false, offset: 0, limit: 25 } };
      if (path === "/incidents/P1ABC23") return { json: { incident: { ...INCIDENT, description: "Disk is full on db-1.", last_status_change_at: "2026-01-01T01:00:00Z", priority: { summary: "P1", id: "PP" } } } };
      if (path === "/services") {
        return { json: { services: [{ id: "PSVC001", name: "Checkout", status: "active", description: "Checkout API", html_url: "https://acme.pagerduty.com/services/PSVC001", escalation_policy: { summary: "Default", id: "PEP" }, integrations: [{ integration_key: "SECRET-KEY" }] }], more: false } };
      }
      if (path === "/oncalls") {
        return { json: { oncalls: [{ user: { summary: "Ada Lovelace", id: "PUSR1", email: "ada@example.com" }, schedule: { summary: "Primary", id: "PSCH1" }, escalation_policy: { summary: "Default" }, escalation_level: 1, start: "2026-01-01T00:00:00Z", end: "2026-01-08T00:00:00Z" }], more: false } };
      }
      if (path === "/incidents/P1ABC23/log_entries") {
        return { json: { log_entries: [{ id: "R1", type: "trigger_log_entry", summary: "Triggered through the API", created_at: "2026-01-01T00:00:00Z", agent: { summary: "x" }, channel: { type: "api", raw: "SECRET" } }], more: false } };
      }
      return { status: 404, json: { error: { message: "Not Found", code: 2100 } } };
    });
    const map = tools({ fetch });
    const incidents = await run(map, "pagerduty_list_incidents", { statuses: ["triggered"] }) as { items: JsonObject[]; truncated: boolean };
    expect(incidents.items[0]).toMatchObject({
      id: "P1ABC23", incidentNumber: 42, title: "Disk full", status: "triggered", urgency: "high", service: "Checkout",
      createdAt: "2026-01-01T00:00:00Z", htmlUrl: "https://acme.pagerduty.com/incidents/P1ABC23"
    });
    expect(incidents.truncated).toBe(false);
    expect(JSON.stringify(incidents)).not.toMatch(/SECRET|ada@example|first_trigger|alert_counts|teams/);
    const incident = await run(map, "pagerduty_get_incident", { incidentId: "P1ABC23" });
    expect(incident).toMatchObject({ id: "P1ABC23", description: "Disk is full on db-1.", priority: "P1", assignees: ["Ada Lovelace"] });
    expect(JSON.stringify(incident)).not.toMatch(/SECRET|ada@example/);
    const services = await run(map, "pagerduty_list_services");
    expect(services).toEqual({ items: [{ id: "PSVC001", name: "Checkout", status: "active", description: "Checkout API", htmlUrl: "https://acme.pagerduty.com/services/PSVC001", escalationPolicy: "Default" }], truncated: false });
    const oncalls = await run(map, "pagerduty_list_oncalls", { scheduleIds: ["PSCH1"] }) as { items: JsonObject[] };
    expect(oncalls.items[0]).toEqual({ user: "Ada Lovelace", schedule: "Primary", escalationPolicy: "Default", escalationLevel: 1, start: "2026-01-01T00:00:00Z", end: "2026-01-08T00:00:00Z" });
    const entries = await run(map, "pagerduty_list_log_entries", { incidentId: "P1ABC23" }) as { items: JsonObject[] };
    expect(entries.items[0]).toEqual({ id: "R1", type: "trigger_log_entry", summary: "Triggered through the API", createdAt: "2026-01-01T00:00:00Z" });
    expect(JSON.stringify([services, oncalls, entries])).not.toMatch(/SECRET|ada@example/);
  });

  it("sends list filters as the API's array parameters", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { incidents: [], oncalls: [], more: false } }));
    const map = tools({ fetch });
    await run(map, "pagerduty_list_incidents", { statuses: ["triggered", "acknowledged"], serviceIds: ["PSVC001"], since: "2026-01-01T00:00:00Z", until: "2026-02-01T00:00:00Z" });
    await run(map, "pagerduty_list_oncalls", { scheduleIds: ["PSCH1", "PSCH2"], escalationPolicyIds: ["PEP1"] });
    const first = requests[0]!.url.searchParams;
    expect(first.getAll("statuses[]")).toEqual(["triggered", "acknowledged"]);
    expect(first.getAll("service_ids[]")).toEqual(["PSVC001"]);
    expect(first.get("since")).toBe("2026-01-01T00:00:00Z");
    expect(first.get("until")).toBe("2026-02-01T00:00:00Z");
    expect(first.get("limit")).toBe("25");
    expect(first.get("offset")).toBe("0");
    const second = requests[1]!.url.searchParams;
    expect(second.getAll("schedule_ids[]")).toEqual(["PSCH1", "PSCH2"]);
    expect(second.getAll("escalation_policy_ids[]")).toEqual(["PEP1"]);
  });

  it("caps text and the JSON result and returns whole records only", async () => {
    const long = "x".repeat(50_000);
    const { fetch } = fakeFetch((request) => request.url.pathname === "/incidents"
      ? { json: { incidents: Array.from({ length: 25 }, (_, n) => ({ ...INCIDENT, id: `P${n}`, title: long })), more: false } }
      : request.url.pathname.endsWith("/log_entries")
        ? { json: { log_entries: Array.from({ length: 5 }, (_, n) => ({ id: `R${n}`, type: "note", summary: long })), more: false } }
        : { json: { incident: { ...INCIDENT, description: long } } });
    const map = tools({ fetch, maxResults: 25 });
    const list = await run(map, "pagerduty_list_incidents") as { items: Array<{ id: string; title: string }>; truncated: boolean };
    expect(JSON.stringify(list).length).toBeLessThanOrEqual(65_536);
    expect(list.items.length).toBeGreaterThan(0);
    list.items.forEach((item, index) => expect(item.id).toBe(`P${index}`));
    expect(list.items.every((item) => item.title.length <= 500)).toBe(true);
    const incident = await run(map, "pagerduty_get_incident", { incidentId: "P1ABC23" }) as { description: string };
    expect(incident.description.length).toBeLessThanOrEqual(4_000);
    const entries = await run(map, "pagerduty_list_log_entries", { incidentId: "P1ABC23" }) as { items: Array<{ summary: string }> };
    expect(entries.items.every((entry) => entry.summary.length <= 500)).toBe(true);
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => request.url.pathname.endsWith("/notes")
      ? { status: 201, json: { note: { id: "PN1", content: "looking", created_at: "2026-01-01T00:00:00Z", user: { summary: "Bot" } } } }
      : { json: { incident: INCIDENT } });
    const map = tools({ fetch });
    const created = await run(map, "pagerduty_create_incident", { serviceId: "PSVC001", title: "Disk full", urgency: "low", body: "db-1 is at 100%" });
    await run(map, "pagerduty_update_incident", { incidentId: "P1ABC23", status: "acknowledged" });
    await run(map, "pagerduty_update_incident", { incidentId: "P1ABC23", status: "resolved" });
    const note = await run(map, "pagerduty_add_note", { incidentId: "P1ABC23", content: "looking" });
    expect(requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([
      "POST /incidents", "PUT /incidents/P1ABC23", "PUT /incidents/P1ABC23", "POST /incidents/P1ABC23/notes"
    ]);
    expect(requests[0]!.body).toEqual({
      incident: { type: "incident", title: "Disk full", service: { id: "PSVC001", type: "service_reference" }, urgency: "low", body: { type: "incident_body", details: "db-1 is at 100%" } }
    });
    expect(requests[1]!.body).toEqual({ incident: { type: "incident_reference", status: "acknowledged" } });
    expect(requests[2]!.body).toEqual({ incident: { type: "incident_reference", status: "resolved" } });
    expect(requests[3]!.body).toEqual({ note: { content: "looking" } });
    for (const request of requests) expect(request.headers["Content-Type"]).toBe("application/json");
    expect(created).toMatchObject({ id: "P1ABC23", title: "Disk full" });
    expect(note).toEqual({ id: "PN1", content: "looking", createdAt: "2026-01-01T00:00:00Z", user: "Bot" });
  });

  it("refuses an id or name that could change the request path, without calling PagerDuty", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const badIds = ["", "../x", "P1/../P2", "P1/notes", "P1?x=1", "P1#f", "P1 2", "P1\n", "%2e%2e", "x".repeat(100), "P1\\x", 12, null, {}, ["P1"]];
    for (const incidentId of badIds) {
      await expect(run(map, "pagerduty_get_incident", { incidentId: incidentId as never })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "pagerduty_list_log_entries", { incidentId: incidentId as never })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "pagerduty_update_incident", { incidentId: incidentId as never, status: "resolved" })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "pagerduty_add_note", { incidentId: incidentId as never, content: "x" })).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "pagerduty_create_incident", { serviceId: incidentId as never, title: "t" })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "pagerduty_list_incidents", { serviceIds: ["P1/../x"] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "pagerduty_list_incidents", { serviceIds: "PSVC001" as never })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "pagerduty_list_incidents", { serviceIds: Array.from({ length: 100 }, () => "P1") })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "pagerduty_list_incidents", { statuses: ["bogus"] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "pagerduty_list_incidents", { since: "yesterday; drop" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "pagerduty_list_incidents", { since: "2".repeat(100) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "pagerduty_list_oncalls", { scheduleIds: ["a b"] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "pagerduty_list_oncalls", { escalationPolicyIds: [1 as never] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "pagerduty_update_incident", { incidentId: "P1", status: "triggered" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "pagerduty_update_incident", { incidentId: "P1" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "pagerduty_create_incident", { serviceId: "PSVC001", title: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "pagerduty_create_incident", { serviceId: "PSVC001", title: "t".repeat(2000) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "pagerduty_create_incident", { serviceId: "PSVC001", title: "t", urgency: "urgent" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "pagerduty_create_incident", { serviceId: "PSVC001", title: "t", body: "b".repeat(100_000) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "pagerduty_add_note", { incidentId: "P1", content: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "pagerduty_add_note", { incidentId: "P1", content: "x".repeat(100_000) })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const cases: Array<[number, string, JsonObject]> = [
      [401, "unauthorized", { error: { message: `Unauthorized ${TOKEN}`, code: 2006 } }],
      [403, "forbidden", { error: { message: `Access denied ${TOKEN}`, code: 2010, errors: ["SECRET-DETAIL"] } }],
      [404, "not_found", { error: { message: "Not Found SECRET-QUERY", code: 2100 } }],
      [429, "rate_limited", { error: { message: "Retry later", code: 2020 } }],
      [500, "http_error", { error: { message: "boom SECRET-BODY", code: 1000 } }],
      [302, "http_error", { message: "moved" }]
    ];
    for (const [status, code, body] of cases) {
      const { fetch, requests } = fakeFetch(() => ({ status, json: body }));
      const error = await run(tools({ fetch }), "pagerduty_get_incident", { incidentId: "P1ABC23" }).catch((e: unknown) => e) as InstanceType<typeof PagerDutyModule.PagerDutyToolError>;
      expect(error).toBeInstanceOf(pagerduty.PagerDutyToolError);
      expect(error.code).toBe(code);
      expect(error.status).toBe(status);
      expect(error.message).toContain(String(status));
      expect(error.message).not.toMatch(/SECRET|fixture-pagerduty-token|Retry later|moved|boom|Access denied|Unauthorized|Not Found/);
      expect(requests).toHaveLength(1);
    }
    const scoped = fakeFetch(() => ({ status: 403, json: { error: { message: "x", code: 2010 } } }));
    const error = await run(tools({ fetch: scoped.fetch }), "pagerduty_get_incident", { incidentId: "P1" }).catch((e: unknown) => e) as InstanceType<typeof PagerDutyModule.PagerDutyToolError>;
    expect(error.pagerdutyCode).toBe("2010");
    expect(error.message).toContain("2010");
    const notJson = fakeFetch(() => ({ text: "<html>" }));
    await expect(run(tools({ fetch: notJson.fetch }), "pagerduty_get_incident", { incidentId: "P1" })).rejects.toMatchObject({ code: "invalid_response" });
    const wrongShape = fakeFetch(() => ({ json: { not: "a list" } }));
    await expect(run(tools({ fetch: wrongShape.fetch }), "pagerduty_list_services")).rejects.toMatchObject({ code: "invalid_response" });
    const hung: PagerDutyFetch = (_url, init) => new Promise((_resolve, reject) => { init.signal.addEventListener("abort", () => reject(new Error("aborted"))); });
    await expect(run(tools({ fetch: hung, timeoutMs: 20 }), "pagerduty_list_services")).rejects.toMatchObject({ code: "timeout" });
    const broken: PagerDutyFetch = async () => { throw new Error(`connect failed ${TOKEN}`); };
    const failure = await run(tools({ fetch: broken }), "pagerduty_list_services").catch((e: unknown) => e) as Error;
    expect(failure.message).not.toContain(TOKEN);
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { services: [], more: false } }));
    let n = 0;
    const getApiKey = vi.fn(async () => `fixture-key-${++n}`);
    const map = new Map(pagerduty.createPagerDutyTools({ getApiKey, fromEmail: EMAIL, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "pagerduty_list_services");
    await run(map, "pagerduty_list_services");
    expect(getApiKey).toHaveBeenCalledTimes(2);
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Token token=fixture-key-1", "Token token=fixture-key-2"]);
    const rejecting = new Map(pagerduty.createPagerDutyTools({ getApiKey: async () => { throw new Error("vault says SECRET-VAULT"); }, fromEmail: EMAIL, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(rejecting, "pagerduty_list_services").catch((e: unknown) => e) as Error & { code: string };
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("SECRET-VAULT");
    const unusable = new Map(pagerduty.createPagerDutyTools({ getApiKey: () => "has space", fromEmail: EMAIL, fetch }).map((tool) => [tool.name, tool]));
    await expect(run(unusable, "pagerduty_list_services")).rejects.toMatchObject({ code: "credential_unavailable" });
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { incidents: [], more: false } }));
    const base = { apiKey: TOKEN, fromEmail: EMAIL, readOnly: true, region: "eu", maxResults: 1, timeoutMs: -5 };
    const inherited = Object.create(base) as PagerDutyToolsOptions;
    expect(() => pagerduty.createPagerDutyTools(inherited)).toThrow(/exactly one/);
    const own = Object.assign(Object.create(base) as object, { apiKey: TOKEN, fromEmail: EMAIL, fetch }) as PagerDutyToolsOptions;
    const map = new Map(pagerduty.createPagerDutyTools(own).map((tool) => [tool.name, tool]));
    expect([...map.keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    await run(map, "pagerduty_list_incidents", Object.create({ statuses: ["bogus"], serviceIds: ["../x"] }) as JsonObject);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.origin).toBe("https://api.pagerduty.com");
    expect(requests[0]!.url.searchParams.get("statuses[]")).toBeNull();
    expect(requests[0]!.url.searchParams.get("service_ids[]")).toBeNull();
    await expect(run(map, "pagerduty_get_incident", Object.create({ incidentId: "P1" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "pagerduty_create_incident", Object.create({ serviceId: "PSVC001", title: "t" }) as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(1);
    const noEmail = Object.assign(Object.create({ fromEmail: EMAIL }) as object, { apiKey: TOKEN }) as PagerDutyToolsOptions;
    expect(() => pagerduty.createPagerDutyTools(noEmail)).toThrow(TypeError);
  });

  it("refuses a write when no approveTool handler is configured, and PagerDuty is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { incident: INCIDENT } }));
    const model = scriptedModel({ id: "pagerduty-write-model", turns: [
      { toolCalls: [{ id: "call-1", name: "pagerduty_update_incident", arguments: { incidentId: "P1ABC23", status: "acknowledged" } }] },
      "Done."
    ] });
    const output = await runAgent({ name: "Responder", model: model.id, tools: pagerduty.createPagerDutyTools({ apiKey: TOKEN, fromEmail: EMAIL, fetch }) }, "Acknowledge P1ABC23.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "pagerduty_update_incident", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool with the incident's critical risk, and calls PagerDuty only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { incident: INCIDENT } }));
    const turns = (id: string) => scriptedModel({ id, turns: [
      { toolCalls: [{ id: "call-1", name: "pagerduty_create_incident", arguments: { serviceId: "PSVC001", title: "Disk full" } }] },
      "Done."
    ] });
    const refused = vi.fn(() => ({ approved: false, reason: "no" }));
    let model = turns("pagerduty-create-model-1");
    await runAgent({ name: "Responder", model: model.id, tools: pagerduty.createPagerDutyTools({ apiKey: TOKEN, fromEmail: EMAIL, fetch }) }, "Page the team.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "pagerduty_create_incident", risk: "critical" });
    expect(requests).toHaveLength(0);
    model = turns("pagerduty-create-model-2");
    const approved = await runAgent({ name: "Responder", model: model.id, tools: pagerduty.createPagerDutyTools({ apiKey: TOKEN, fromEmail: EMAIL, fetch }) }, "Page the team.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true });
    expect(requests.map((r) => r.method)).toEqual(["POST"]);
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    const controller = new AbortController();
    controller.abort();
    await expect(run(tools({ fetch }), "pagerduty_list_services", {}, { signal: controller.signal } as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
    await expect(run(tools({ fetch }), "pagerduty_add_note", { incidentId: "P1", content: "x" }, { signal: controller.signal } as ToolExecutionContext))
      .rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    const live = new AbortController();
    const slow: PagerDutyFetch = (_url, init) => new Promise((_resolve, reject) => { init.signal.addEventListener("abort", () => reject(new Error("x"))); });
    const pending = run(tools({ fetch: slow }), "pagerduty_list_services", {}, { signal: live.signal } as ToolExecutionContext);
    live.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
  });

  it("write tools send the From header and refuse to build without fromEmail", async () => {
    expect(() => pagerduty.createPagerDutyTools({ apiKey: TOKEN })).toThrow(TypeError);
    for (const bad of ["", "nobody", "a@b", "a b@example.com", "@example.com", "a@@example.com", "a@example.com\n", `${"a".repeat(300)}@example.com`, 5, null]) {
      expect(() => pagerduty.createPagerDutyTools({ apiKey: TOKEN, fromEmail: bad as string })).toThrow(TypeError);
      expect(() => pagerduty.createPagerDutyTools({ apiKey: TOKEN, fromEmail: bad as string, readOnly: true })).toThrow(TypeError);
    }
    // Read-only tools make no write, so they need no From address.
    expect(() => pagerduty.createPagerDutyTools({ apiKey: TOKEN, readOnly: true })).not.toThrow();
    const { fetch, requests } = fakeFetch((request) => ({ json: request.url.pathname.endsWith("/notes") ? { note: { id: "PN1" } } : { incident: INCIDENT } }));
    const map = tools({ fetch });
    await run(map, "pagerduty_add_note", { incidentId: "P1ABC23", content: "hi" });
    await run(map, "pagerduty_update_incident", { incidentId: "P1ABC23", status: "resolved" });
    await run(map, "pagerduty_create_incident", { serviceId: "PSVC001", title: "t" });
    await run(map, "pagerduty_get_incident", { incidentId: "P1ABC23" });
    expect(requests.map((r) => r.headers.From)).toEqual([EMAIL, EMAIL, EMAIL, undefined]);
  });

  it("lists incidents newest first by sending sort_by created_at:desc, and claims no order for log entries", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { incidents: [], log_entries: [], more: false } }));
    const map = tools({ fetch });
    await run(map, "pagerduty_list_incidents");
    await run(map, "pagerduty_list_incidents", { statuses: ["triggered"] });
    await run(map, "pagerduty_list_log_entries", { incidentId: "P1ABC23" });
    expect(requests[0]!.url.searchParams.getAll("sort_by")).toEqual(["created_at:desc"]);
    expect(requests[1]!.url.searchParams.getAll("sort_by")).toEqual(["created_at:desc"]);
    expect(requests[2]!.url.searchParams.get("sort_by")).toBeNull();
    expect(map.get("pagerduty_list_incidents")!.description).toContain("newest first");
    expect(map.get("pagerduty_list_log_entries")!.description).not.toContain("newest first");
  });

  it("tells the model PagerDuty's default one-month window and six-month range for listed incidents", () => {
    const { fetch } = fakeFetch();
    const schema = tools({ fetch }).get("pagerduty_list_incidents")!.inputSchema as { properties: Record<string, { description?: string }> };
    expect(schema.properties.since!.description).toContain("last month");
    expect(schema.properties.since!.description).toContain("6 months");
  });
});
