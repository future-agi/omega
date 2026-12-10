import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as CalendlyModule from "./calendly.js";
import type { CalendlyFetch, CalendlyToolName, CalendlyToolsOptions } from "./calendly.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let calendly: typeof CalendlyModule;
beforeEach(async () => {
  calendly ??= await import("./calendly.js");
});

const TOKEN = "fixture-calendly-token";
const API = "https://api.calendly.com";
const ME = `${API}/users/1001`;

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly redirect: string | undefined;
  readonly signal: AbortSignal;
}

function fakeFetch(reply: (request: Recorded) => { status?: number; json?: unknown; text?: string } = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: CalendlyFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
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

function tools(options: Partial<CalendlyToolsOptions> & { fetch: CalendlyFetch }): Map<string, ToolDefinition> {
  return new Map(calendly.createCalendlyTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: CalendlyToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: CalendlyToolName[] = [
  "calendly_get_current_user", "calendly_list_event_types", "calendly_list_scheduled_events",
  "calendly_get_scheduled_event", "calendly_list_invitees"
];
const WRITE_TOOLS: CalendlyToolName[] = ["calendly_create_scheduling_link", "calendly_cancel_event"];

/** A fetch that answers by path with canned Calendly-format bodies. */
function api(routes: Record<string, unknown>) {
  return fakeFetch((request) => {
    const body = routes[`${request.method} ${request.url.pathname}`];
    return body === undefined ? { status: 404, json: { title: "Resource Not Found" } } : { json: body };
  });
}

describe("createCalendlyTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    const names = (options: Partial<CalendlyToolsOptions> = {}) => calendly.createCalendlyTools({ token: TOKEN, fetch, ...options }).map((tool) => tool.name);
    expect(names()).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    // Calendly has no tool that deletes a record, so allowDelete false leaves the same set, with no delete tool in it.
    expect(names({ allowDelete: false })).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    expect(names().filter((name) => name.includes("delete"))).toEqual([]);
    expect(names({ readOnly: true })).toEqual(READ_TOOLS);
    expect(names({ readOnly: true, allowDelete: true })).toEqual(READ_TOOLS);
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    const { fetch } = fakeFetch();
    expect(() => calendly.createCalendlyTools({ fetch } as CalendlyToolsOptions)).toThrow(TypeError);
    expect(() => calendly.createCalendlyTools({ fetch, token: TOKEN, getToken: () => TOKEN })).toThrow(TypeError);
    expect(() => calendly.createCalendlyTools({ fetch, token: "has space" })).toThrow(TypeError);
    expect(() => calendly.createCalendlyTools({ fetch, token: "" })).toThrow(TypeError);
    expect(() => calendly.createCalendlyTools({ fetch, getToken: "nope" as never })).toThrow(TypeError);
    expect(() => calendly.createCalendlyTools(null as never)).toThrow(TypeError);
    expect(() => calendly.createCalendlyTools({ fetch, token: "bad token\n" })).toThrow(expect.objectContaining({ message: expect.not.stringContaining("bad token") }));
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    const { fetch } = fakeFetch();
    for (const key of ["readOnly", "allowDelete"] as const) {
      for (const bad of ["false", "true", 0, 1, null, "no"]) {
        expect(() => calendly.createCalendlyTools({ fetch, token: TOKEN, [key]: bad } as never), `${key}=${String(bad)}`).toThrow(TypeError);
      }
      expect(() => calendly.createCalendlyTools({ fetch, token: TOKEN, [key]: true })).not.toThrow();
      expect(() => calendly.createCalendlyTools({ fetch, token: TOKEN, [key]: false })).not.toThrow();
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, "100", null]) {
      expect(() => calendly.createCalendlyTools({ fetch, token: TOKEN, timeoutMs: bad } as never), `timeoutMs=${String(bad)}`).toThrow(TypeError);
    }
    expect(() => calendly.createCalendlyTools({ fetch, token: TOKEN, timeoutMs: 2_147_483_647 })).not.toThrow();
    expect(() => calendly.createCalendlyTools({ fetch, token: TOKEN, timeoutMs: 1 })).not.toThrow();
    for (const bad of [0, 1.5, -2, "5", null]) {
      expect(() => calendly.createCalendlyTools({ fetch, token: TOKEN, maxResults: bad } as never), `maxResults=${String(bad)}`).toThrow(TypeError);
    }
    expect(calendly.CALENDLY_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(calendly.CALENDLY_MAX_RESULTS).toBeGreaterThanOrEqual(25);
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(map.get(name)!.annotations, name).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(map.get(name)!.annotations?.auth?.length, name).toBeGreaterThan(0);
      expect(map.get(name)!.annotations?.dataClasses?.length, name).toBeGreaterThan(0);
    }
    for (const name of WRITE_TOOLS) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true });
      expect(["high", "critical"], name).toContain(annotations.risk);
      expect(annotations.approval?.mode, name).not.toBe("never");
    }
    expect(map.get("calendly_cancel_event")!.annotations).toMatchObject({ risk: "critical" });
    expect(map.get("calendly_create_scheduling_link")!.annotations).toMatchObject({ risk: "high" });
  });

  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = api({
      "GET /users/me": { resource: { uri: ME, name: "Ada" } },
      "GET /event_types": { collection: [], pagination: {} }
    });
    const map = tools({ fetch });
    await run(map, "calendly_get_current_user");
    await run(map, "calendly_list_event_types");
    expect(requests.length).toBeGreaterThanOrEqual(2);
    for (const request of requests) {
      expect(request.url.origin).toBe(API);
      expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.url.href).not.toContain(TOKEN);
      expect(JSON.stringify(request.body ?? null)).not.toContain(TOKEN);
      expect(request.redirect).toBe("manual");
      expect(Object.entries(request.headers).filter(([key]) => key !== "Authorization").map(([, value]) => value).join(" ")).not.toContain(TOKEN);
    }
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    const page = (from: number, count: number, next: string | undefined) => ({
      collection: Array.from({ length: count }, (_, i) => ({ uri: `${API}/event_types/${from + i}`, name: `Type ${from + i}`, active: true })),
      pagination: next === undefined ? { next_page: null } : { next_page: next, next_page_token: "t" }
    });
    const routes = (request: Recorded) => {
      if (request.url.pathname === "/users/me") return { json: { resource: { uri: ME } } };
      const token = request.url.searchParams.get("page_token");
      if (token === null) return { json: page(1, 3, `${API}/event_types?user=${encodeURIComponent(ME)}&page_token=p2`) };
      if (token === "p2") return { json: page(4, 3, `${API}/event_types?user=${encodeURIComponent(ME)}&page_token=p3`) };
      return { json: page(7, 3, undefined) };
    };

    let fake = fakeFetch(routes);
    let out = await run(tools({ fetch: fake.fetch, maxResults: 5 }), "calendly_list_event_types") as { eventTypes: unknown[]; truncated: boolean };
    expect(out.eventTypes).toHaveLength(5);
    expect(out.truncated).toBe(true);

    fake = fakeFetch(routes);
    out = await run(tools({ fetch: fake.fetch, maxResults: 50, maxPages: 2 }), "calendly_list_event_types") as typeof out;
    expect(out.eventTypes).toHaveLength(6);
    expect(out.truncated).toBe(true);
    expect(fake.requests.filter((request) => request.url.pathname === "/event_types")).toHaveLength(2);

    fake = fakeFetch(routes);
    out = await run(tools({ fetch: fake.fetch, maxResults: 50 }), "calendly_list_event_types") as typeof out;
    expect(out.eventTypes).toHaveLength(9);
    expect(out.truncated).toBe(false);
  });

  it("refuses a next page link on another origin", async () => {
    const { fetch, requests } = fakeFetch((request) => {
      if (request.url.pathname === "/users/me") return { json: { resource: { uri: ME } } };
      return { json: { collection: [{ uri: `${API}/event_types/1`, name: "A" }], pagination: { next_page: "https://evil.example/event_types?page_token=x" } } };
    });
    await expect(run(tools({ fetch }), "calendly_list_event_types")).rejects.toMatchObject({ name: "CalendlyToolError", code: "invalid_response" });
    expect(requests.every((request) => request.url.origin === API)).toBe(true);
    expect(requests.map((request) => request.url.pathname)).toEqual(["/users/me", "/event_types"]);
    for (const next of ["http://api.calendly.com/event_types?page_token=x", "https://api.calendly.com:8443/event_types?page_token=x", "https://api.calendly.com/users?page_token=x"]) {
      const bad = fakeFetch((request) => request.url.pathname === "/users/me"
        ? { json: { resource: { uri: ME } } }
        : { json: { collection: [], pagination: { next_page: next } } });
      await expect(run(tools({ fetch: bad.fetch }), "calendly_list_event_types"), next).rejects.toMatchObject({ code: "invalid_response" });
    }
  });

  it("read tools project compact JSON", async () => {
    const { fetch } = api({
      "GET /users/me": { resource: { uri: ME, name: "Ada", email: "ada@example.com", timezone: "Europe/London", current_organization: `${API}/organizations/9`, avatar_url: "https://x/y.png", scheduling_url: "https://calendly.com/ada" } },
      "GET /event_types": { collection: [{ uri: `${API}/event_types/5`, name: "Intro", active: true, slug: "intro", duration: 30, kind: "solo", scheduling_url: "https://calendly.com/ada/intro", custom_questions: [{ name: "q" }], internal_note: "secret-ish" }], pagination: {} },
      "GET /scheduled_events": { collection: [{ uri: `${API}/scheduled_events/7`, name: "Intro", status: "active", start_time: "2026-11-20T10:00:00Z", end_time: "2026-11-20T10:30:00Z", event_type: `${API}/event_types/5`, location: { type: "zoom", join_url: "https://zoom.example/j/1" }, invitees_counter: { total: 1, active: 1, limit: 1 }, event_memberships: [{ user: ME }], calendar_event: { kind: "google" } }], pagination: {} },
      "GET /scheduled_events/7": { resource: { uri: `${API}/scheduled_events/7`, name: "Intro", status: "active", start_time: "2026-11-20T10:00:00Z", end_time: "2026-11-20T10:30:00Z" } },
      "GET /scheduled_events/7/invitees": { collection: [{ uri: `${API}/scheduled_events/7/invitees/3`, name: "Bob", email: "bob@example.com", status: "active", timezone: "UTC", created_at: "2026-11-01T00:00:00Z", tracking: { utm_source: "x" }, questions_and_answers: [{ answer: "private" }] }], pagination: {} }
    });
    const map = tools({ fetch });
    const user = await run(map, "calendly_get_current_user");
    expect(user).toMatchObject({ uri: ME, name: "Ada", timezone: "Europe/London", currentOrganization: `${API}/organizations/9` });
    expect(JSON.stringify(user)).not.toContain("ada@example.com");
    expect(JSON.stringify(user)).not.toContain("avatar");

    const types = await run(map, "calendly_list_event_types") as { eventTypes: Array<Record<string, unknown>> };
    expect(types.eventTypes[0]).toMatchObject({ uri: `${API}/event_types/5`, name: "Intro", active: true, duration: 30, schedulingUrl: "https://calendly.com/ada/intro" });
    expect(JSON.stringify(types)).not.toContain("custom_questions");
    expect(JSON.stringify(types)).not.toContain("secret-ish");

    const events = await run(map, "calendly_list_scheduled_events") as { events: Array<Record<string, unknown>> };
    expect(events.events[0]).toMatchObject({ uri: `${API}/scheduled_events/7`, status: "active", startTime: "2026-11-20T10:00:00Z", endTime: "2026-11-20T10:30:00Z" });
    expect(JSON.stringify(events)).not.toContain("calendar_event");
    expect(JSON.stringify(events)).not.toContain("event_memberships");

    const one = await run(map, "calendly_get_scheduled_event", { eventUuid: "7" });
    expect(one).toMatchObject({ uri: `${API}/scheduled_events/7`, name: "Intro" });

    const invitees = await run(map, "calendly_list_invitees", { eventUuid: "7" }) as { invitees: Array<Record<string, unknown>> };
    expect(invitees.invitees[0]).toMatchObject({ name: "Bob", status: "active", timezone: "UTC", createdAt: "2026-11-01T00:00:00Z" });
    expect(JSON.stringify(invitees)).not.toContain("private");
    expect(JSON.stringify(invitees)).not.toContain("utm_source");
  });

  it("caps the size of a result and drops whole records", async () => {
    const big = Array.from({ length: 100 }, (_, i) => ({ uri: `${API}/event_types/${i}`, name: "N".repeat(2000), active: true }));
    const { fetch } = fakeFetch((request) => request.url.pathname === "/users/me"
      ? { json: { resource: { uri: ME } } }
      : { json: { collection: big, pagination: {} } });
    const out = await run(tools({ fetch, maxResults: calendly.CALENDLY_MAX_RESULTS }), "calendly_list_event_types") as { eventTypes: Array<{ name: string }>; truncated: boolean };
    expect(out.truncated).toBe(true);
    expect(out.eventTypes.length).toBeLessThan(100);
    expect(out.eventTypes.every((entry) => entry.name.length === 2000)).toBe(true);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(calendly.CALENDLY_MAX_RESULT_BYTES);
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = api({
      "POST /scheduling_links": { resource: { booking_url: "https://calendly.com/d/abc-123/intro", owner: `${API}/event_types/5`, owner_type: "EventType" } },
      "POST /scheduled_events/7/cancellation": { resource: { canceled_by: "Ada", canceler_type: "host", reason: "ill", created_at: "2026-11-20T09:00:00Z" } }
    });
    const map = tools({ fetch });
    const link = await run(map, "calendly_create_scheduling_link", { eventTypeUuid: "5" });
    expect(requests[0]).toMatchObject({ method: "POST", headers: expect.objectContaining({ "Content-Type": "application/json" }) });
    expect(requests[0]!.url.pathname).toBe("/scheduling_links");
    expect(requests[0]!.body).toEqual({ max_event_count: 1, owner: `${API}/event_types/5`, owner_type: "EventType" });
    expect(link).toMatchObject({ bookingUrl: "https://calendly.com/d/abc-123/intro" });

    await run(map, "calendly_create_scheduling_link", { eventTypeUuid: `${API}/event_types/5`, maxEventCount: 1 });
    expect(requests[1]!.body).toEqual({ max_event_count: 1, owner: `${API}/event_types/5`, owner_type: "EventType" });
    await expect(run(map, "calendly_create_scheduling_link", { eventTypeUuid: "5", maxEventCount: 0 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "calendly_create_scheduling_link", { eventTypeUuid: "5", maxEventCount: 1.5 })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(2);

    const canceled = await run(map, "calendly_cancel_event", { eventUuid: "7", reason: "ill" });
    expect(requests[2]).toMatchObject({ method: "POST" });
    expect(requests[2]!.url.pathname).toBe("/scheduled_events/7/cancellation");
    expect(requests[2]!.body).toEqual({ reason: "ill" });
    expect(canceled).toMatchObject({ canceled: true, eventUuid: "7" });

    await run(map, "calendly_cancel_event", { eventUuid: "7" });
    expect(requests[3]!.body).toEqual({});
  });

  it("refuses a scheduling link that books more than one event, before any request", async () => {
    const { fetch, requests } = api({ "POST /scheduling_links": { resource: { booking_url: "https://calendly.com/d/abc-123/intro" } } });
    const map = tools({ fetch });
    for (const count of [2, 3, 100, "1", null]) {
      await expect(run(map, "calendly_create_scheduling_link", { eventTypeUuid: "5", maxEventCount: count as never }), String(count)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
    const schema = map.get("calendly_create_scheduling_link")!.inputSchema as { properties: Record<string, Record<string, unknown>> };
    expect(schema.properties.maxEventCount).toMatchObject({ enum: [1] });
    expect(map.get("calendly_create_scheduling_link")!.description).not.toContain("limited-use");
  });

  it("is exported from the @omega/core root", async () => {
    const root = (await import("../index.js")) as unknown as Record<string, unknown>;
    expect(root.createCalendlyTools).toBe(calendly.createCalendlyTools);
    expect(root.CalendlyToolError).toBe(calendly.CalendlyToolError);
    expect(root.CALENDLY_DEFAULT_TIMEOUT_MS).toBe(calendly.CALENDLY_DEFAULT_TIMEOUT_MS);
    expect(root.CALENDLY_MAX_RESULTS).toBe(calendly.CALENDLY_MAX_RESULTS);
    expect(root.CALENDLY_MAX_RESULT_BYTES).toBe(calendly.CALENDLY_MAX_RESULT_BYTES);
  }, 60_000); // a cold import of the whole package root can pass 5 s on a loaded runner

  it("turns a CalendlyToolError thrown by getToken into credential_unavailable without its message", async () => {
    const { fetch, requests } = api({ "GET /scheduled_events/7": { resource: { uri: `${API}/scheduled_events/7` } } });
    const getToken = async (): Promise<string> => { throw new calendly.CalendlyToolError("vault says secret-detail", "unauthorized", 401, "vault_code"); };
    const map = new Map(calendly.createCalendlyTools({ getToken, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(map, "calendly_get_scheduled_event", { eventUuid: "7" }).catch((e: Error) => e) as InstanceType<typeof calendly.CalendlyToolError>;
    expect(error).toBeInstanceOf(calendly.CalendlyToolError);
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("secret-detail");
    expect(error.status).toBeUndefined();
    expect(error.vendorCode).toBeUndefined();
    expect(requests).toHaveLength(0);
  });

  it("keeps a full list when the next page link would not be followed", async () => {
    const { fetch, requests } = fakeFetch((request) => request.url.pathname === "/users/me"
      ? { json: { resource: { uri: ME } } }
      : { json: { collection: [{ uri: `${API}/event_types/1`, name: "A" }], pagination: { next_page: "https://evil.example/event_types?page_token=x" } } });
    const out = await run(tools({ fetch, maxResults: 1 }), "calendly_list_event_types") as { eventTypes: unknown[]; truncated: boolean };
    expect(out.eventTypes).toHaveLength(1);
    expect(out.truncated).toBe(true);
    const capped = await run(tools({ fetch, maxPages: 1 }), "calendly_list_event_types") as { eventTypes: unknown[]; truncated: boolean };
    expect(capped).toMatchObject({ truncated: true });
    expect(requests.every((request) => request.url.origin === API)).toBe(true);
  });

  it("refuses an id or name that could change the request path, without calling Calendly", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const bad = ["", "../users/me", "7/invitees", "7?x=1", "7#f", "a b", "7\n", "%2e%2e", "7/../8", "x".repeat(10_000), "\u0000", "é"];
    for (const id of bad) {
      for (const name of ["calendly_get_scheduled_event", "calendly_list_invitees", "calendly_cancel_event"] as const) {
        await expect(run(map, name, { eventUuid: id }), `${name} ${JSON.stringify(id.slice(0, 12))}`).rejects.toMatchObject({ code: "invalid_input" });
      }
      await expect(run(map, "calendly_create_scheduling_link", { eventTypeUuid: id })).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const input of [{ eventUuid: 7 }, { eventUuid: null }, {}, { eventUuid: ["7"] }, { eventUuid: { uuid: "7" } }]) {
      await expect(run(map, "calendly_get_scheduled_event", input as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "calendly_list_scheduled_events", { minStartTime: "tomorrow" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "calendly_list_scheduled_events", { maxStartTime: "2026-13-45T00:00:00Z" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "calendly_list_scheduled_events", { status: "deleted" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "calendly_cancel_event", { eventUuid: "7", reason: "r".repeat(5000) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "calendly_cancel_event", { eventUuid: "7", reason: 5 as never })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "calendly_list_invitees", { eventUuid: "7", includeEmail: "true" as never })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("accepts a uuid or an api.calendly.com resource URI and refuses a URI on another origin", async () => {
    const { fetch, requests } = api({
      "GET /scheduled_events/7": { resource: { uri: `${API}/scheduled_events/7`, name: "Intro" } },
      "GET /scheduled_events": { collection: [], pagination: {} }
    });
    const map = tools({ fetch });
    await run(map, "calendly_get_scheduled_event", { eventUuid: "7" });
    await run(map, "calendly_get_scheduled_event", { eventUuid: `${API}/scheduled_events/7` });
    expect(requests.map((request) => request.url.pathname)).toEqual(["/scheduled_events/7", "/scheduled_events/7"]);

    await run(map, "calendly_list_scheduled_events", { user: "1001" });
    await run(map, "calendly_list_scheduled_events", { user: ME });
    expect(requests[2]!.url.searchParams.get("user")).toBe(ME);
    expect(requests[3]!.url.searchParams.get("user")).toBe(ME);

    const before = requests.length;
    const refused = [
      "https://evil.example/scheduled_events/7",
      "http://api.calendly.com/scheduled_events/7",
      "https://api.calendly.com.evil.example/scheduled_events/7",
      "https://user@api.calendly.com/scheduled_events/7",
      "https://api.calendly.com:444/scheduled_events/7",
      `${API}/users/7`,
      `${API}/scheduled_events/7/invitees`,
      `${API}/scheduled_events/7?x=1`,
      `${API}/scheduled_events/7#x`,
      `${API}/scheduled_events/`,
      `${API}/scheduled_events/../users/7`
    ];
    for (const uri of refused) {
      await expect(run(map, "calendly_get_scheduled_event", { eventUuid: uri }), uri).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "calendly_list_scheduled_events", { user: "https://evil.example/users/1" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(before);
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const cases: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json: { title: "Nope", message: `leaked ${TOKEN} ada@example.com`, code: "token_expired" } }));
      let caught: unknown;
      try {
        await run(tools({ fetch }), "calendly_get_scheduled_event", { eventUuid: "7" });
      } catch (error) {
        caught = error;
      }
      expect(caught, String(status)).toBeInstanceOf(calendly.CalendlyToolError);
      const error = caught as InstanceType<typeof calendly.CalendlyToolError>;
      expect(error.code).toBe(code);
      expect(error.status).toBe(status);
      expect(error.message).toContain(String(status));
      expect(error.message).not.toContain(TOKEN);
      expect(error.message).not.toContain("ada@example.com");
      expect(error.message).not.toContain("Nope");
      expect(error.message).not.toContain("scheduled_events/7");
    }
    const withCode = fakeFetch(() => ({ status: 400, json: { code: "invalid_argument", message: "free text" } }));
    await expect(run(tools({ fetch: withCode.fetch }), "calendly_get_scheduled_event", { eventUuid: "7" })).rejects.toMatchObject({ code: "http_error", status: 400, vendorCode: "invalid_argument" });
    const hostile = fakeFetch(() => ({ status: 400, json: { code: `bad code ${TOKEN}` } }));
    const error = await run(tools({ fetch: hostile.fetch }), "calendly_get_scheduled_event", { eventUuid: "7" }).catch((e: Error) => e);
    expect((error as Error).message).not.toContain(TOKEN);
    const notJson = fakeFetch(() => ({ text: "<html>" }));
    await expect(run(tools({ fetch: notJson.fetch }), "calendly_get_scheduled_event", { eventUuid: "7" })).rejects.toMatchObject({ code: "invalid_response" });
    const broken = (async () => { throw new Error(`connect failed with ${TOKEN}`); }) as CalendlyFetch;
    const failure = await run(tools({ fetch: broken }), "calendly_get_scheduled_event", { eventUuid: "7" }).catch((e: Error) => e);
    expect((failure as Error).message).not.toContain(TOKEN);
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = api({ "GET /scheduled_events/7": { resource: { uri: `${API}/scheduled_events/7` } } });
    let n = 0;
    const getToken = vi.fn(async () => `fixture-token-${++n}`);
    const map = new Map(calendly.createCalendlyTools({ getToken, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "calendly_get_scheduled_event", { eventUuid: "7" });
    await run(map, "calendly_get_scheduled_event", { eventUuid: "7" });
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(requests.map((request) => request.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);

    const failing = new Map(calendly.createCalendlyTools({ getToken: async () => { throw new Error("vault says secret-detail"); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "calendly_get_scheduled_event", { eventUuid: "7" }).catch((e: Error) => e) as InstanceType<typeof calendly.CalendlyToolError>;
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("secret-detail");
    const bad = new Map(calendly.createCalendlyTools({ getToken: async () => "has a space", fetch }).map((tool) => [tool.name, tool]));
    await expect(run(bad, "calendly_get_scheduled_event", { eventUuid: "7" })).rejects.toMatchObject({ code: "credential_unavailable" });
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = api({ "GET /scheduled_events/7": { resource: { uri: `${API}/scheduled_events/7` } } });
    expect(() => calendly.createCalendlyTools(Object.create({ token: TOKEN, fetch }) as CalendlyToolsOptions)).toThrow(TypeError);
    const inherited = Object.create({ readOnly: true, allowDelete: "false", timeoutMs: -5, maxResults: 0 }) as CalendlyToolsOptions;
    Object.assign(inherited, { token: TOKEN, fetch });
    expect(calendly.createCalendlyTools(inherited).map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);

    const map = tools({ fetch });
    const input = Object.create({ eventUuid: "7" }) as JsonObject;
    await expect(run(map, "calendly_get_scheduled_event", input)).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
    const withBase = Object.create({ includeEmail: true }) as JsonObject;
    withBase.eventUuid = "7";
    const emailFetch = api({ "GET /scheduled_events/7/invitees": { collection: [{ name: "Bob", email: "bob@example.com" }], pagination: {} } });
    const out = await run(tools({ fetch: emailFetch.fetch }), "calendly_list_invitees", withBase);
    expect(JSON.stringify(out)).not.toContain("bob@example.com");
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = api({ "GET /scheduled_events/7": { resource: {} } });
    const controller = new AbortController();
    controller.abort();
    const context = { signal: controller.signal } as ToolExecutionContext;
    await expect(run(tools({ fetch }), "calendly_get_scheduled_event", { eventUuid: "7" }, context)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);

    const hang = (() => new Promise(() => {})) as unknown as CalendlyFetch;
    const live = new AbortController();
    const pending = run(tools({ fetch: hang }), "calendly_get_scheduled_event", { eventUuid: "7" }, { signal: live.signal } as ToolExecutionContext);
    live.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    const slow = run(tools({ fetch: hang, timeoutMs: 20 }), "calendly_get_scheduled_event", { eventUuid: "7" });
    await expect(slow).rejects.toMatchObject({ code: "timeout" });
  });

  it("leaves invitee emails out unless includeEmail is true", async () => {
    const { fetch } = api({
      "GET /users/me": { resource: { uri: ME, name: "Ada", email: "ada@example.com" } },
      "GET /scheduled_events/7/invitees": { collection: [{ name: "Bob", email: "bob@example.com", status: "active" }], pagination: {} }
    });
    const map = tools({ fetch });
    expect(JSON.stringify(await run(map, "calendly_list_invitees", { eventUuid: "7" }))).not.toContain("bob@example.com");
    expect(JSON.stringify(await run(map, "calendly_list_invitees", { eventUuid: "7", includeEmail: false }))).not.toContain("bob@example.com");
    const withEmail = await run(map, "calendly_list_invitees", { eventUuid: "7", includeEmail: true }) as { invitees: Array<Record<string, unknown>> };
    expect(withEmail.invitees[0]).toMatchObject({ name: "Bob", email: "bob@example.com" });
    expect(JSON.stringify(await run(map, "calendly_get_current_user"))).not.toContain("ada@example.com");
    expect(await run(map, "calendly_get_current_user", { includeEmail: true })).toMatchObject({ email: "ada@example.com" });
  });

  function linkModel() {
    return scriptedModel({ id: "calendly-link-model", turns: [
      { toolCalls: [{ id: "call-1", name: "calendly_create_scheduling_link", arguments: { eventTypeUuid: "5" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Calendly is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { resource: { booking_url: "https://calendly.com/d/x" } } }));
    const link = (extra: { approveTool?: never } | Record<string, unknown>) => {
      const model = linkModel();
      return runAgent({ name: "Scheduler", model: model.id, tools: calendly.createCalendlyTools({ token: TOKEN, fetch }) }, "Make a link.", {
        providers: [model], autoTracing: false, ...extra
      });
    };
    const output = await link({});
    expect(output.toolResults[0]).toMatchObject({ name: "calendly_create_scheduling_link", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);

    const refused = vi.fn(() => ({ approved: false, reason: "no" }));
    const denied = await link({ approveTool: refused });
    expect(refused).toHaveBeenCalledOnce();
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    const approved = await link({ approveTool: () => ({ approved: true }) });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { bookingUrl: "https://calendly.com/d/x" } });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });

  it("refuses the critical-risk cancel when no approveTool handler is configured, and Calendly is not called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { resource: { canceled_by: "Ada" } } }));
    const model = scriptedModel({ id: "calendly-cancel-model", turns: [
      { toolCalls: [{ id: "call-1", name: "calendly_cancel_event", arguments: { eventUuid: "7", reason: "ill" } }] },
      "Done."
    ] });
    const output = await runAgent({ name: "Scheduler", model: model.id, tools: calendly.createCalendlyTools({ token: TOKEN, fetch }) }, "Cancel event 7.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "calendly_cancel_event", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });
});
