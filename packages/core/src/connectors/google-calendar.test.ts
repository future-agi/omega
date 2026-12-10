import { describe, expect, it } from "vitest";
import { runAgent } from "../framework.js";
import type { JsonObject, ModelProvider, ModelResponse, ToolDefinition, ToolExecutionContext } from "../types.js";
import type { GoogleCalendarToolsOptions } from "./google-calendar.js";

// Loaded per test, so each test fails by name (not the whole file at import) while the module does not exist yet.
const load = () => import("./google-calendar.js");

const TOKEN = "fixture-calendar-token";

interface Recorded {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
}

type Responder = (request: Recorded) => Response | Promise<Response>;

/** A fetch that records every request and answers from `responder`. */
function fakeFetch(responder: Responder): { fetch: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const request: Recorded = {
      method: init?.method ?? "GET",
      url: String(input),
      headers,
      body: typeof init?.body === "string" ? init.body : undefined
    };
    calls.push(request);
    return responder(request);
  };
  return { fetch: fetchImpl as typeof fetch, calls };
}

function json(value: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...extra } });
}

const context = {} as ToolExecutionContext;
const ORIGIN = "https://www.googleapis.com/calendar/v3";

async function toolsWith(responder: Responder, extra: Partial<GoogleCalendarToolsOptions> = {}) {
  const { createGoogleCalendarTools } = await load();
  const fake = fakeFetch(responder);
  const tools = createGoogleCalendarTools({ accessToken: TOKEN, fetch: fake.fetch, allowDelete: true, ...extra });
  const byName = (name: string): ToolDefinition => {
    const found = tools.find((tool) => tool.name === name);
    if (found === undefined) throw new Error(`no tool ${name}`);
    return found;
  };
  return { tools, byName, calls: fake.calls };
}

const READS = ["calendar_list_calendars", "calendar_list_events", "calendar_get_event", "calendar_free_busy", "calendar_current_time"];
const WRITES = ["calendar_create_event", "calendar_update_event", "calendar_move_event", "calendar_delete_event"];

describe("createGoogleCalendarTools: the tool set and its annotations", () => {
  it("returns every tool including calendar_delete_event by default, and omits it with allowDelete false", async () => {
    const { createGoogleCalendarTools } = await load();
    const names = createGoogleCalendarTools({ accessToken: TOKEN }).map((tool) => tool.name);
    expect(names).toEqual([
      "calendar_list_calendars",
      "calendar_list_events",
      "calendar_get_event",
      "calendar_free_busy",
      "calendar_current_time",
      "calendar_create_event",
      "calendar_update_event",
      "calendar_move_event",
      "calendar_delete_event"
    ]);
    const withoutDelete = createGoogleCalendarTools({ accessToken: TOKEN, allowDelete: false }).map((tool) => tool.name);
    expect(withoutDelete).not.toContain("calendar_delete_event");
    expect(withoutDelete).toHaveLength(8);
    expect(createGoogleCalendarTools({ accessToken: TOKEN, tools: ["calendar_delete_event"] }).map((t) => t.name)).toEqual(["calendar_delete_event"]);
    expect(() => createGoogleCalendarTools({ accessToken: TOKEN, allowDelete: false, tools: ["calendar_delete_event"] })).toThrow(TypeError);
    expect(() => createGoogleCalendarTools({ accessToken: TOKEN, tools: ["nope" as never] })).toThrow(TypeError);
    expect(createGoogleCalendarTools({ accessToken: TOKEN, tools: ["calendar_get_event", "calendar_list_events"] }).map((t) => t.name))
      .toEqual(["calendar_list_events", "calendar_get_event"]);
  });

  it("annotates read tools readOnly, openWorld and low risk", async () => {
    const { createGoogleCalendarTools } = await load();
    const tools = createGoogleCalendarTools({ accessToken: TOKEN }).filter((t) => READS.includes(t.name));
    expect(tools).toHaveLength(READS.length);
    for (const tool of tools) {
      expect(tool.annotations, tool.name).toMatchObject({ readOnly: true, openWorld: true, risk: "low" });
      expect(tool.annotations?.destructive, tool.name).toBeUndefined();
      expect(tool.annotations?.auth?.[0]?.type, tool.name).toBe("oauth2");
      expect(tool.annotations?.dataClasses?.length, tool.name).toBeGreaterThan(0);
    }
  });

  it("annotates every write tool destructive, openWorld and high risk, with no approval opt-out", async () => {
    const { createGoogleCalendarTools } = await load();
    const tools = createGoogleCalendarTools({ accessToken: TOKEN, allowDelete: true }).filter((t) => WRITES.includes(t.name));
    expect(tools.map((t) => t.name).sort()).toEqual([...WRITES].sort());
    for (const tool of tools) {
      expect(tool.annotations, tool.name).toMatchObject({ destructive: true, openWorld: true, risk: "high" });
      expect(tool.annotations?.readOnly, tool.name).toBeUndefined();
      expect(tool.annotations?.approval, tool.name).toBeUndefined();
      expect(tool.annotations?.auth?.[0]?.scopes?.[0], tool.name).toMatch(/^https:\/\/www\.googleapis\.com\/auth\/calendar/);
    }
  });

  it("every tool has a closed object input schema", async () => {
    const { createGoogleCalendarTools } = await load();
    for (const tool of createGoogleCalendarTools({ accessToken: TOKEN, allowDelete: true })) {
      expect(tool.inputSchema, tool.name).toMatchObject({ type: "object", additionalProperties: false });
    }
  });

  it("requires exactly one of accessToken and getAccessToken, and bounds the numeric options", async () => {
    const { createGoogleCalendarTools, GOOGLE_CALENDAR_TOOL_NAMES } = await load();
    expect(GOOGLE_CALENDAR_TOOL_NAMES).toHaveLength(9);
    expect(() => createGoogleCalendarTools({})).toThrow(TypeError);
    expect(() => createGoogleCalendarTools({ accessToken: TOKEN, getAccessToken: () => TOKEN })).toThrow(TypeError);
    expect(() => createGoogleCalendarTools({ accessToken: "" })).toThrow(TypeError);
    expect(() => createGoogleCalendarTools({ accessToken: TOKEN, timeoutMs: 0 })).toThrow(RangeError);
    expect(() => createGoogleCalendarTools({ accessToken: TOKEN, timeoutMs: 300_001 })).toThrow(RangeError);
    expect(() => createGoogleCalendarTools({ accessToken: TOKEN, maxEvents: 251 })).toThrow(RangeError);
    expect(() => createGoogleCalendarTools({ accessToken: TOKEN, maxEvents: 1.5 })).toThrow(RangeError);
    expect(() => createGoogleCalendarTools({ accessToken: TOKEN, sendUpdates: "sometimes" as never })).toThrow(TypeError);
    expect(() => createGoogleCalendarTools({ accessToken: TOKEN, now: "nope" as never })).toThrow(TypeError);
  });

  it("never takes an option from a polluted Object.prototype: an inherited token or allowDelete false counts for nothing", async () => {
    const { createGoogleCalendarTools } = await load();
    const proto = Object.prototype as Record<string, unknown>;
    let threw: unknown;
    let names: string[] = [];
    try {
      proto.accessToken = TOKEN;
      proto.allowDelete = false;
      try {
        createGoogleCalendarTools({});
      } catch (error) {
        threw = error;
      }
      names = createGoogleCalendarTools({ getAccessToken: () => TOKEN }).map((t) => t.name);
    } finally {
      delete proto.accessToken;
      delete proto.allowDelete;
    }
    expect(threw).toBeInstanceOf(TypeError);
    expect(names).toContain("calendar_delete_event");
  });
});

describe("read tools: request shapes and projections", () => {
  it("calendar_list_calendars projects id, summary, timeZone, accessRole and primary", async () => {
    const { byName, calls } = await toolsWith(() => json({ items: [{ id: "me@example.com", summary: "Me", timeZone: "Europe/Paris", accessRole: "owner", primary: true, secret: "x" }] }));
    const result = await byName("calendar_list_calendars").execute({}, context);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url.startsWith(`${ORIGIN}/users/me/calendarList`)).toBe(true);
    expect(result).toEqual({ calendars: [{ id: "me@example.com", summary: "Me", timeZone: "Europe/Paris", accessRole: "owner", primary: true }] });
  });

  it("calendar_list_events sends timeMin, timeMax, q, singleEvents and orderBy, follows nextPageToken to the cap and marks truncated", async () => {
    let page = 0;
    const { byName, calls } = await toolsWith(() => {
      page += 1;
      return json({
        items: [
          { id: `e${page}a`, summary: `Event ${page}a`, start: { dateTime: "2026-11-20T10:00:00Z" }, end: { dateTime: "2026-11-20T11:00:00Z" }, location: "Room 1", status: "confirmed", htmlLink: "https://example.com/e", description: "d".repeat(3000), organizer: { email: "boss@example.com", displayName: "Boss" }, attendees: [{ email: "team@example.com", responseStatus: "accepted", displayName: "Team" }], hangoutLink: "ignored" },
          { id: `e${page}b`, summary: `Event ${page}b`, start: { date: "2026-11-21" }, end: { date: "2026-11-22" } }
        ],
        nextPageToken: `page-${page + 1}`
      });
    }, { maxEvents: 3 });
    const result = await byName("calendar_list_events").execute({ calendarId: "primary", timeMin: "2026-11-20T00:00:00Z", timeMax: "2026-11-30T00:00:00Z", q: "standup" }, context) as { events: JsonObject[]; truncated?: boolean };
    expect(calls).toHaveLength(2);
    const first = new URL(calls[0]!.url);
    expect(first.origin + first.pathname).toBe(`${ORIGIN}/calendars/primary/events`);
    expect(first.searchParams.get("timeMin")).toBe("2026-11-20T00:00:00Z");
    expect(first.searchParams.get("timeMax")).toBe("2026-11-30T00:00:00Z");
    expect(first.searchParams.get("q")).toBe("standup");
    expect(first.searchParams.get("singleEvents")).toBe("true");
    expect(first.searchParams.get("orderBy")).toBe("startTime");
    expect(first.searchParams.get("maxResults")).toBe("3");
    expect(new URL(calls[1]!.url).searchParams.get("pageToken")).toBe("page-2");
    expect(result.events).toHaveLength(3);
    expect(result.truncated).toBe(true);
    expect(result.events[0]).toMatchObject({
      id: "e1a",
      summary: "Event 1a",
      start: { dateTime: "2026-11-20T10:00:00Z" },
      end: { dateTime: "2026-11-20T11:00:00Z" },
      location: "Room 1",
      status: "confirmed",
      htmlLink: "https://example.com/e",
      attendees: [{ email: "team@example.com", responseStatus: "accepted" }],
      organizer: "boss@example.com"
    });
    expect(JSON.stringify(result.events[0])).not.toContain("hangoutLink");
    expect(JSON.stringify(result.events[0])).not.toContain("displayName");
    expect(String(result.events[0]!.description).length).toBeLessThan(2100);
    expect(String(result.events[0]!.description)).toContain("truncated");
  });

  it("calendar_list_events refuses timeMin after timeMax and a non-RFC 3339 time", async () => {
    const { byName, calls } = await toolsWith(() => json({ items: [] }));
    const list = byName("calendar_list_events");
    await expect(list.execute({ timeMin: "2026-11-30T00:00:00Z", timeMax: "2026-11-20T00:00:00Z" }, context)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(list.execute({ timeMin: "next tuesday", timeMax: "2026-11-20T00:00:00Z" }, context)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(list.execute({ timeMin: "2026-11-20", timeMax: "2026-11-21" }, context)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(list.execute({ timeMin: "2026-11-20T00:00:00", timeMax: "2026-11-21T00:00:00Z" }, context)).rejects.toMatchObject({ code: "invalid_input" });
    expect(calls).toHaveLength(0);
    await expect(list.execute({ timeMin: "2026-11-20T00:00:00+01:00", timeMax: "2026-11-21T00:00:00.500Z" }, context)).resolves.toEqual({ events: [] });
  });

  it("calendar_get_event reads one event with encoded ids", async () => {
    const { byName, calls } = await toolsWith(() => json({ id: "ev1", summary: "Lunch", start: { dateTime: "2026-11-20T12:00:00Z" } }));
    expect(await byName("calendar_get_event").execute({ calendarId: "primary", eventId: "ev1" }, context)).toMatchObject({ id: "ev1", summary: "Lunch" });
    expect(calls[0]).toMatchObject({ method: "GET", url: `${ORIGIN}/calendars/primary/events/ev1` });
  });

  it("calendar_free_busy posts items and returns busy intervals per calendar", async () => {
    const { byName, calls } = await toolsWith(() => json({
      calendars: {
        "me@example.com": { busy: [{ start: "2026-11-20T10:00:00Z", end: "2026-11-20T11:00:00Z" }] },
        "gone@example.com": { busy: [], errors: [{ domain: "global", reason: "notFound", detail: "secret detail" }] }
      }
    }));
    const result = await byName("calendar_free_busy").execute({ timeMin: "2026-11-20T00:00:00Z", timeMax: "2026-11-21T00:00:00Z", calendarIds: ["me@example.com", "gone@example.com"] }, context);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe(`${ORIGIN}/freeBusy`);
    expect(JSON.parse(calls[0]!.body!)).toEqual({ timeMin: "2026-11-20T00:00:00Z", timeMax: "2026-11-21T00:00:00Z", items: [{ id: "me@example.com" }, { id: "gone@example.com" }] });
    expect(result).toEqual({
      calendars: {
        "me@example.com": { busy: [{ start: "2026-11-20T10:00:00Z", end: "2026-11-20T11:00:00Z" }] },
        "gone@example.com": { busy: [], errors: ["notFound"] }
      }
    });
    await expect(byName("calendar_free_busy").execute({ timeMin: "2026-11-20T00:00:00Z", timeMax: "2026-11-21T00:00:00Z", calendarIds: Array.from({ length: 21 }, (_, i) => `c${i}@example.com`) }, context)).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("write tools: request shapes", () => {
  it("calendar_create_event posts the event with sendUpdates all by default", async () => {
    const { byName, calls } = await toolsWith(() => json({ id: "new1", htmlLink: "https://example.com/new1", status: "confirmed" }));
    const result = await byName("calendar_create_event").execute({
      calendarId: "primary",
      summary: "Planning",
      start: { dateTime: "2026-11-20T10:00:00", timeZone: "Europe/Paris" },
      end: { dateTime: "2026-11-20T11:00:00", timeZone: "Europe/Paris" },
      description: "Quarterly planning",
      location: "Room 2",
      attendees: ["team@example.com"]
    }, context);
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(calls[0]!.method).toBe("POST");
    expect(url.origin + url.pathname).toBe(`${ORIGIN}/calendars/primary/events`);
    expect(url.searchParams.get("sendUpdates")).toBe("all");
    expect(calls[0]!.headers["content-type"]).toContain("application/json");
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      summary: "Planning",
      start: { dateTime: "2026-11-20T10:00:00", timeZone: "Europe/Paris" },
      end: { dateTime: "2026-11-20T11:00:00", timeZone: "Europe/Paris" },
      description: "Quarterly planning",
      location: "Room 2",
      attendees: [{ email: "team@example.com" }]
    });
    expect(result).toMatchObject({ id: "new1", htmlLink: "https://example.com/new1" });
    const { createGoogleCalendarTools } = await load();
    const loud = fakeFetch(() => json({ id: "n" }));
    const tool = createGoogleCalendarTools({ accessToken: TOKEN, fetch: loud.fetch, sendUpdates: "all", tools: ["calendar_create_event"] })[0]!;
    await tool.execute({ summary: "A", start: { date: "2026-11-20" }, end: { date: "2026-11-21" } }, context);
    expect(new URL(loud.calls[0]!.url).searchParams.get("sendUpdates")).toBe("all");
    expect(new URL(loud.calls[0]!.url).pathname).toBe("/calendar/v3/calendars/primary/events");
    await expect(tool.execute({ summary: "A", start: { date: "2026-11-20" }, end: { date: "2026-11-21" }, attendees: ["not an address"] }, context)).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("calendar_update_event patches only the given fields", async () => {
    const { byName, calls } = await toolsWith(() => json({ id: "ev1", summary: "Renamed" }));
    await byName("calendar_update_event").execute({ calendarId: "primary", eventId: "ev1", summary: "Renamed" }, context);
    const url = new URL(calls[0]!.url);
    expect(calls[0]!.method).toBe("PATCH");
    expect(url.pathname).toBe("/calendar/v3/calendars/primary/events/ev1");
    expect(url.searchParams.get("sendUpdates")).toBe("all");
    expect(JSON.parse(calls[0]!.body!)).toEqual({ summary: "Renamed" });
    await expect(byName("calendar_update_event").execute({ calendarId: "primary", eventId: "ev1" }, context)).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("calendar_move_event posts move with the destination calendar", async () => {
    const { byName, calls } = await toolsWith(() => json({ id: "ev1", summary: "Moved" }));
    await byName("calendar_move_event").execute({ calendarId: "primary", eventId: "ev1", destinationCalendarId: "team@group.calendar.google.com" }, context);
    const url = new URL(calls[0]!.url);
    expect(calls[0]!.method).toBe("POST");
    expect(url.pathname).toBe("/calendar/v3/calendars/primary/events/ev1/move");
    expect(url.searchParams.get("destination")).toBe("team@group.calendar.google.com");
    expect(url.searchParams.get("sendUpdates")).toBe("all");
  });

  it("calendar_delete_event sends DELETE with encoded ids", async () => {
    const { byName, calls } = await toolsWith(() => new Response(null, { status: 204 }));
    const result = await byName("calendar_delete_event").execute({ calendarId: "team@group.calendar.google.com", eventId: "ev_1" }, context);
    expect(calls[0]!.method).toBe("DELETE");
    expect(calls[0]!.url.startsWith(`${ORIGIN}/calendars/team%40group.calendar.google.com/events/ev_1`)).toBe(true);
    expect(result).toEqual({ deleted: true, eventId: "ev_1" });
  });

  it("calendar_current_time uses the injected clock and the calendar's time zone", async () => {
    const now = () => new Date("2026-11-19T10:00:00.000Z");
    const offline = await toolsWith(() => json({}), { now });
    expect(await offline.byName("calendar_current_time").execute({}, context)).toMatchObject({ now: "2026-11-19T10:00:00.000Z" });
    expect(offline.calls).toHaveLength(0);
    const online = await toolsWith(() => json({ kind: "calendar#setting", id: "timezone", value: "Asia/Tokyo" }), { now });
    expect(await online.byName("calendar_current_time").execute({ calendarId: "primary" }, context)).toEqual({ now: "2026-11-19T10:00:00.000Z", timeZone: "Asia/Tokyo" });
    expect(online.calls[0]!.url).toBe(`${ORIGIN}/users/me/settings/timezone`);
  });

  it("encodes calendar ids with @ and refuses ids over the length cap", async () => {
    const { byName, calls } = await toolsWith(() => json({ id: "ev1" }));
    await byName("calendar_get_event").execute({ calendarId: "a.b-c_d@group.calendar.google.com", eventId: "ev1" }, context);
    expect(calls[0]!.url).toContain("/calendars/a.b-c_d%40group.calendar.google.com/events/ev1");
    const get = byName("calendar_get_event");
    for (const calendarId of ["x".repeat(257), "", "a/b@example.com", "a b@example.com", "../x", "a?b@example.com"]) {
      await expect(get.execute({ calendarId, eventId: "ev1" }, context), calendarId).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(get.execute({ calendarId: "primary", eventId: "a/b" }, context)).rejects.toMatchObject({ code: "invalid_input" });
    expect(calls).toHaveLength(1);
  });
});

describe("HTTP behaviour", () => {
  it("sends the token only in the Authorization header and never echoes it into an error", async () => {
    const { byName, calls } = await toolsWith(() => json({ error: { code: 403, message: `bad ${TOKEN}`, errors: [{ reason: "forbidden", message: TOKEN }] } }, 403));
    const error = await byName("calendar_get_event").execute({ calendarId: "primary", eventId: "ev1" }, context).catch((e: unknown) => e) as Error & { status: number; code: string };
    expect(error.name).toBe("GoogleCalendarError");
    expect(error).toMatchObject({ status: 403, code: "forbidden" });
    expect(JSON.stringify({ message: error.message, stack: error.stack?.split("\n")[0] })).not.toContain(TOKEN);
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]!.url).not.toContain(TOKEN);
    expect(calls[0]!.body).toBeUndefined();

    const { createGoogleCalendarTools } = await load();
    const broken = createGoogleCalendarTools({ getAccessToken: () => { throw new Error(`leak ${TOKEN}`); }, fetch: fakeFetch(() => json({})).fetch })[0]!;
    const failed = await broken.execute({}, context).catch((e: unknown) => e) as Error & { code: string };
    expect(failed.code).toBe("token_unavailable");
    expect(failed.message).not.toContain(TOKEN);
    const bad = createGoogleCalendarTools({ getAccessToken: () => "has space", fetch: fakeFetch(() => json({})).fetch })[0]!;
    await expect(bad.execute({}, context)).rejects.toMatchObject({ code: "invalid_token" });
  });

  it("retries a 429 once with Retry-After, then fails payload-free", async () => {
    let seen = 0;
    const retried = await toolsWith(() => {
      seen += 1;
      return seen === 1 ? json({ error: { status: "RESOURCE_EXHAUSTED" } }, 429, { "retry-after": "0" }) : json({ items: [] });
    });
    expect(await retried.byName("calendar_list_calendars").execute({}, context)).toEqual({ calendars: [] });
    expect(retried.calls).toHaveLength(2);

    const stuck = await toolsWith(() => json({ error: { errors: [{ reason: "rateLimitExceeded", message: "private" }] } }, 429, { "retry-after": "0" }));
    const error = await stuck.byName("calendar_list_calendars").execute({}, context).catch((e: unknown) => e) as Error & { status: number; code: string };
    expect(error).toMatchObject({ status: 429, code: "rateLimitExceeded" });
    expect(error.message).not.toContain("private");
    expect(stuck.calls).toHaveLength(2);

    const unavailable = await toolsWith(() => new Response("down", { status: 503 }));
    await expect(unavailable.byName("calendar_list_calendars").execute({}, context)).rejects.toMatchObject({ status: 503, code: "http_error" });
    expect(unavailable.calls).toHaveLength(2);
  });

  it("maps a bad body, a network failure and an aborted run to typed codes", async () => {
    const notJson = await toolsWith(() => new Response("not json"));
    await expect(notJson.byName("calendar_list_calendars").execute({}, context)).rejects.toMatchObject({ code: "invalid_response" });
    const down = await toolsWith(() => { throw new Error("socket"); });
    await expect(down.byName("calendar_list_calendars").execute({}, context)).rejects.toMatchObject({ code: "network" });
    const controller = new AbortController();
    controller.abort();
    const aborted = await toolsWith(() => json({ items: [] }));
    await expect(aborted.byName("calendar_list_calendars").execute({}, { signal: controller.signal } as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
  });
});

describe("approval through the real runtime", () => {
  function callsOnce(name: string, args: JsonObject): ModelProvider {
    let turn = 0;
    return {
      id: "scripted",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        turn += 1;
        return turn === 1 ? { content: "", toolCalls: [{ id: "c1", name, arguments: args }] } : { content: "done" };
      }
    };
  }
  const agent = (tools: ToolDefinition[]) => ({ name: "Calendar", instructions: "Use the tools.", model: "scripted", tools });
  const createArgs = { summary: "Sync", start: { dateTime: "2026-11-20T10:00:00Z" }, end: { dateTime: "2026-11-20T10:30:00Z" } };

  it("refuses a write tool when no approveTool handler is configured, and never calls Google", async () => {
    const { tools, calls } = await toolsWith(() => json({ id: "n1" }));
    const out = await runAgent(agent(tools), "Book a sync.", { providers: [callsOnce("calendar_create_event", createArgs)] });
    expect(out.toolResults[0]).toMatchObject({ ok: false });
    expect(JSON.stringify(out.toolResults[0])).toContain("no approval handler is configured");
    expect(calls).toHaveLength(0);
  });

  it("asks the approveTool handler before a write, runs it on approval and refuses it on denial", async () => {
    const asked: string[] = [];
    const approved = await toolsWith(() => json({ id: "n1" }));
    const yes = await runAgent(agent(approved.tools), "Book a sync.", {
      providers: [callsOnce("calendar_create_event", createArgs)],
      approveTool: (request) => {
        asked.push(`${request.toolName}:${request.risk}`);
        return { approved: true };
      }
    });
    expect(asked).toEqual(["calendar_create_event:high"]);
    expect(yes.toolResults[0]).toMatchObject({ ok: true, content: { id: "n1" } });
    expect(approved.calls).toHaveLength(1);

    const denied = await toolsWith(() => new Response(null, { status: 204 }));
    const no = await runAgent(agent(denied.tools), "Delete it.", {
      providers: [callsOnce("calendar_delete_event", { eventId: "ev1" })],
      approveTool: () => ({ approved: false, reason: "not now" })
    });
    expect(no.toolResults[0]).toMatchObject({ ok: false });
    expect(denied.calls).toHaveLength(0);
  });

  it("runs a read tool without asking for approval", async () => {
    const asked: string[] = [];
    const { tools, calls } = await toolsWith(() => json({ items: [{ id: "me@example.com", summary: "Me" }] }));
    const out = await runAgent(agent(tools), "List calendars.", {
      providers: [callsOnce("calendar_list_calendars", {})],
      approveTool: (request) => {
        asked.push(request.toolName);
        return { approved: false };
      }
    });
    expect(asked).toEqual([]);
    expect(out.toolResults[0]).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
  });
});

describe("retry rule and local validation", () => {
  const down = () => new Response("down", { status: 503 });
  const limited = () => json({ error: { status: "RESOURCE_EXHAUSTED" } }, 429, { "retry-after": "0" });
  const start = { dateTime: "2026-11-20T10:00:00Z" };
  const end = { dateTime: "2026-11-20T11:00:00Z" };
  const attempts: [string, JsonObject][] = [
    ["calendar_update_event", { calendarId: "primary", eventId: "ev1", summary: "Renamed" }],
    ["calendar_move_event", { calendarId: "primary", eventId: "ev1", destinationCalendarId: "team@group.calendar.google.com" }],
    ["calendar_delete_event", { calendarId: "primary", eventId: "ev1" }]
  ];
  for (const [name, input] of attempts) {
    it(`does not retry a 503 on ${name}`, async () => {
      const { byName, calls } = await toolsWith(down);
      await expect(byName(name).execute(input, context)).rejects.toMatchObject({ status: 503 });
      expect(calls).toHaveLength(1);
    });
  }

  it("retries a 503 once on list_events and free_busy", async () => {
    const list = await toolsWith(down);
    await expect(list.byName("calendar_list_events").execute({ timeMin: "2026-11-20T00:00:00Z", timeMax: "2026-11-21T00:00:00Z" }, context)).rejects.toMatchObject({ status: 503 });
    expect(list.calls).toHaveLength(2);
    const busy = await toolsWith(down);
    await expect(busy.byName("calendar_free_busy").execute({ timeMin: "2026-11-20T00:00:00Z", timeMax: "2026-11-21T00:00:00Z", calendarIds: ["me@example.com"] }, context)).rejects.toMatchObject({ status: 503 });
    expect(busy.calls).toHaveLength(2);
  });

  it("retries a 429 once on create", async () => {
    const { byName, calls } = await toolsWith(limited);
    await expect(byName("calendar_create_event").execute({ calendarId: "primary", summary: "Planning", start, end }, context)).rejects.toMatchObject({ status: 429 });
    expect(calls).toHaveLength(2);
  });

  it("keeps odd ids from changing the request path or query", async () => {
    const { byName, calls } = await toolsWith(() => json({ id: "ev1" }));
    for (const id of ["../x", "%2e%2e", "a?b", "a/b"]) {
      await byName("calendar_get_event").execute({ calendarId: "primary", eventId: id }, context).catch(() => undefined);
      await byName("calendar_get_event").execute({ calendarId: `${id}@example.com`, eventId: "ev1" }, context).catch(() => undefined);
    }
    for (const call of calls) {
      const url = new URL(call.url);
      expect(url.search).toBe("");
      expect(url.pathname).toMatch(/^\/calendar\/v3\/calendars\/[^/]+\/events\/[^/]+$/);
      expect(url.pathname).not.toContain("..");
    }
  });

  it("refuses an impossible all-day date and hour 24 before calling Google", async () => {
    const { byName, calls } = await toolsWith(() => json({ id: "new1" }));
    const create = byName("calendar_create_event");
    await expect(create.execute({ calendarId: "primary", summary: "x", start: { date: "2026-02-31" }, end: { date: "2026-03-02" } }, context)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(create.execute({ calendarId: "primary", summary: "x", start: { dateTime: "2026-01-01T24:00:00Z" }, end: { dateTime: "2026-01-02T01:00:00Z" } }, context)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(create.execute({ calendarId: "primary", summary: "x", start: { date: "2026-02-28" }, end: { date: "2026-03-01" } }, context)).resolves.toBeDefined();
    expect(calls).toHaveLength(1);
  });
});

describe("createGoogleCalendarTools: switches take booleans only", () => {
  it("refuses a non-boolean allowDelete such as \"false\" or \"off\", so a string cannot leave deleting on", async () => {
    const { createGoogleCalendarTools } = await load();
    for (const value of ["false", "off", "FALSE", " 0", 0, null]) {
      expect(() => createGoogleCalendarTools({ accessToken: TOKEN, allowDelete: value as never }), String(value)).toThrow(TypeError);
    }
  });
});
