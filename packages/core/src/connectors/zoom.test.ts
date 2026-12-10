import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as ZoomModule from "./zoom.js";
import type { ZoomFetch, ZoomToolName, ZoomToolsOptions } from "./zoom.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let zoom: typeof ZoomModule;
beforeEach(async () => {
  zoom ??= await import("./zoom.js");
});
afterEach(() => { vi.useRealTimers(); });

const TOKEN = "fixture-zoom-token";
const MEETING = "81234567890";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly rawUrl: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal: AbortSignal;
}

type Reply = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> };

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: ZoomFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method, url: new URL(url), rawUrl: url, headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body), signal: init.signal
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? (answer.json === undefined ? "{}" : JSON.stringify(answer.json));
    const headers = answer.headers ?? {};
    return { status, ok: status >= 200 && status < 300, text: async () => text, headers: { get: (name: string) => headers[name.toLowerCase()] ?? null } };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<ZoomToolsOptions> & { fetch: ZoomFetch }): Map<string, ToolDefinition> {
  return new Map(zoom.createZoomTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: ZoomToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

async function failure(work: Promise<unknown> | (() => unknown)) {
  try {
    await (typeof work === "function" ? work() : work);
  } catch (error) {
    return error as InstanceType<typeof ZoomModule.ZoomToolError>;
  }
  throw new Error("expected a failure");
}

const READ_TOOLS: ZoomToolName[] = ["zoom_list_meetings", "zoom_get_meeting", "zoom_list_recordings", "zoom_get_meeting_participants"];
const WRITE_TOOLS: ZoomToolName[] = ["zoom_create_meeting", "zoom_update_meeting"];
const DELETE_TOOLS: ZoomToolName[] = ["zoom_delete_meeting"];

const MEETING_BODY = {
  id: Number(MEETING), uuid: "abc==", topic: "Standup", type: 2, status: "waiting", start_time: "2024-05-01T10:00:00Z", duration: 30, timezone: "UTC",
  agenda: "Plan", join_url: "https://zoom.us/j/81234567890?pwd=abc", password: "pw1234", start_url: "https://zoom.us/s/81234567890?zak=SECRET",
  host_email: "host@example.com", settings: { host_video: true, internal: "x" }
};

describe("createZoomTools", () => {
  it("returns read, write and delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    const names = (options: Partial<ZoomToolsOptions> = {}) => zoom.createZoomTools({ token: TOKEN, fetch, ...options }).map((tool) => tool.name);
    expect(names()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
    expect(names({ allowDelete: false })).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    expect(names({ readOnly: true })).toEqual(READ_TOOLS);
    expect(names({ readOnly: true, allowDelete: true })).toEqual(READ_TOOLS);
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", async () => {
    const { fetch } = fakeFetch();
    expect(() => zoom.createZoomTools({ fetch })).toThrow(TypeError);
    expect(() => zoom.createZoomTools({ token: TOKEN, getToken: () => TOKEN, fetch })).toThrow(TypeError);
    const bad = "bad token with spaces";
    const error = await failure(() => zoom.createZoomTools({ token: bad, fetch }));
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).not.toContain(bad);
    for (const baseUrl of ["http://evil.example.com", "https://api.zoom.us/v2", "https://user:pw@api.zoom.us", "https://api.zoom.us?q=1", "ftp://127.0.0.1"]) {
      const thrown = await failure(() => zoom.createZoomTools({ token: TOKEN, fetch, baseUrl }));
      expect(thrown).toBeInstanceOf(TypeError);
      expect(thrown.message).not.toContain("pw");
    }
    expect(() => zoom.createZoomTools({ token: TOKEN, fetch, baseUrl: "http://127.0.0.1:8080" })).not.toThrow();
    expect(() => zoom.createZoomTools({ token: TOKEN, fetch, maxResults: 0 })).toThrow(TypeError);
    expect(() => zoom.createZoomTools({ token: TOKEN, fetch, maxResults: zoom.ZOOM_MAX_RESULTS + 1 })).toThrow(TypeError);
    expect(() => zoom.createZoomTools({ token: TOKEN, fetch, timeoutMs: 0 })).toThrow(TypeError);
    expect(() => zoom.createZoomTools({ token: TOKEN, fetch, includeJoinSecrets: "yes" as unknown as boolean })).toThrow(TypeError);
  });

  it("sends the token only in the documented header to the Zoom API", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: MEETING_BODY }));
    await run(tools({ fetch }), "zoom_get_meeting", { meetingId: MEETING });
    expect(requests[0]!.url.origin).toBe("https://api.zoom.us");
    expect(requests[0]!.url.pathname).toBe(`/v2/meetings/${MEETING}`);
    expect(requests[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(requests[0]!.url.href).not.toContain(TOKEN);
    expect(JSON.stringify({ ...requests[0]!.headers, Authorization: "" })).not.toContain(TOKEN);
    expect(zoom.ZOOM_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it("sends reads and writes the way the API documents", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "PATCH" || request.method === "DELETE" ? { status: 204, text: "" }
      : request.method === "POST" ? { status: 201, json: MEETING_BODY } : { json: { meetings: [], participants: [] } });
    const map = tools({ fetch });
    await run(map, "zoom_list_meetings", { userId: "me", type: "upcoming" });
    expect(requests[0]!.url.pathname).toBe("/v2/users/me/meetings");
    expect(requests[0]!.url.searchParams.get("type")).toBe("upcoming");
    await run(map, "zoom_list_recordings", { userId: "me", from: "2024-05-01", to: "2024-05-31" });
    expect(requests[1]!.url.pathname).toBe("/v2/users/me/recordings");
    expect(requests[1]!.url.searchParams.get("from")).toBe("2024-05-01");
    await run(map, "zoom_get_meeting_participants", { meetingUuid: "abc123==" });
    expect(requests[2]!.url.pathname).toBe("/v2/past_meetings/abc123%3D%3D/participants");
    await run(map, "zoom_create_meeting", { topic: "Sync", start_time: "2024-05-03T09:00:00Z", duration: 45, agenda: "Plan" });
    expect(requests[3]).toMatchObject({ method: "POST", body: { topic: "Sync", type: 2, start_time: "2024-05-03T09:00:00Z", duration: 45, agenda: "Plan" } });
    expect(requests[3]!.url.pathname).toBe("/v2/users/me/meetings");
    expect(await run(map, "zoom_update_meeting", { meetingId: MEETING, topic: "Renamed" })).toEqual({ meetingId: MEETING, updated: true });
    expect(requests[4]).toMatchObject({ method: "PATCH", body: { topic: "Renamed" } });
    expect(requests[4]!.url.pathname).toBe(`/v2/meetings/${MEETING}`);
    expect(await run(map, "zoom_delete_meeting", { meetingId: MEETING })).toEqual({ meetingId: MEETING, deleted: true });
    expect(requests[5]).toMatchObject({ method: "DELETE" });
  });

  it("returns whitelisted projections, with the join passcode by default and never the host start link", async () => {
    const { fetch } = fakeFetch((request) => request.url.pathname.endsWith("/recordings")
      ? { json: { meetings: [{ uuid: "u1==", id: 5, topic: "T", start_time: "2024-05-01T10:00:00Z", recording_files: [{ id: "f1", file_type: "MP4", file_size: 10, recording_type: "shared_screen", download_url: "https://zoom.us/rec/download/x", secret: "s" }], junk: 1 }] } }
      : request.url.pathname.endsWith("/participants")
        ? { json: { participants: [{ id: "p1", name: "Ada", user_email: "ada@example.com", join_time: "t1", leave_time: "t2", duration: 60, ip: "1.2.3.4" }] } }
        : { json: MEETING_BODY });
    const withSecrets = tools({ fetch });
    const meeting = await run(withSecrets, "zoom_get_meeting", { meetingId: MEETING });
    expect(meeting).toMatchObject({ id: Number(MEETING), topic: "Standup", join_url: MEETING_BODY.join_url, password: "pw1234", settings: { host_video: true } });
    expect(JSON.stringify(meeting)).not.toContain("SECRET");
    expect(JSON.stringify(meeting)).not.toContain("start_url");
    expect(JSON.stringify(meeting)).not.toContain("host@example.com");
    expect(JSON.stringify(meeting)).not.toContain("internal");
    const without = await run(tools({ fetch, includeJoinSecrets: false }), "zoom_get_meeting", { meetingId: MEETING });
    expect(JSON.stringify(without)).not.toContain("pw1234");
    expect(JSON.stringify(without)).not.toContain("join_url");
    expect(await run(withSecrets, "zoom_list_recordings", { userId: "me" })).toEqual({
      meetings: [{ uuid: "u1==", id: 5, topic: "T", start_time: "2024-05-01T10:00:00Z", recording_files: [{ id: "f1", file_type: "MP4", file_size: 10, recording_type: "shared_screen" }] }], truncated: false
    });
    expect(await run(withSecrets, "zoom_get_meeting_participants", { meetingUuid: "u1" })).toEqual({
      participants: [{ id: "p1", name: "Ada", user_email: "ada@example.com", join_time: "t1", leave_time: "t2", duration: 60 }], truncated: false
    });
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const all = zoom.createZoomTools({ token: TOKEN, fetch });
    for (const tool of all) {
      if (READ_TOOLS.includes(tool.name as ZoomToolName)) {
        expect(tool.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      } else {
        expect(tool.annotations).toMatchObject({ destructive: true, openWorld: true });
        expect(["high", "critical"]).toContain(tool.annotations?.risk);
        expect(tool.annotations?.readOnly).not.toBe(true);
        expect(tool.annotations?.approval?.mode).not.toBe("never");
      }
      expect(tool.annotations?.auth?.[0]).toMatchObject({ type: "http", scheme: "bearer", name: "zoom" });
    }
    expect(all.find((tool) => tool.name === "zoom_delete_meeting")!.annotations?.risk).toBe("critical");
  });

  it("follows the vendor cursor up to maxPages and maxResults and marks truncated", async () => {
    const page = (index: number) => ({ json: { participants: [{ id: `p${index * 2}`, name: "a" }, { id: `p${index * 2 + 1}`, name: "b" }], next_page_token: `tok${index}` } });
    const pages = fakeFetch((_request, index) => page(index));
    const capped = await run(tools({ fetch: pages.fetch, maxPages: 2 }), "zoom_get_meeting_participants", { meetingUuid: "u1" });
    expect(pages.requests).toHaveLength(2);
    expect(pages.requests[1]!.url.searchParams.get("next_page_token")).toBe("tok0");
    expect(capped).toMatchObject({ truncated: true, nextPageToken: "tok1" });
    expect((capped as { participants: unknown[] }).participants).toHaveLength(4);

    const limited = fakeFetch((_request, index) => page(index));
    const result = await run(tools({ fetch: limited.fetch, maxResults: 3 }), "zoom_get_meeting_participants", { meetingUuid: "u1" });
    expect((result as { participants: unknown[] }).participants).toHaveLength(3);
    expect(result).toMatchObject({ truncated: true });

    const done = fakeFetch((_request, index) => index === 0
      ? { json: { meetings: [{ id: 1, topic: "a" }], next_page_token: "t0" } }
      : { json: { meetings: [{ id: 2, topic: "b" }], next_page_token: "" } });
    expect(await run(tools({ fetch: done.fetch }), "zoom_list_meetings", {})).toMatchObject({ truncated: false });
    expect(done.requests).toHaveLength(2);

    const hostile = fakeFetch(() => ({ json: { meetings: [], next_page_token: "https://evil.example.com/x?y=1" } }));
    expect((await failure(run(tools({ fetch: hostile.fetch }), "zoom_list_meetings", {}))).code).toBe("invalid_response");
    expect(hostile.requests).toHaveLength(1);
  });

  it("zoom_list_meetings leaves out join links and passcodes with includeJoinSecrets false", async () => {
    const { fetch } = fakeFetch(() => ({ json: { meetings: [MEETING_BODY], next_page_token: "" } }));
    const listed = await run(tools({ fetch, includeJoinSecrets: false }), "zoom_list_meetings", {});
    expect(listed).toMatchObject({ meetings: [{ id: Number(MEETING), topic: "Standup" }], truncated: false });
    expect(JSON.stringify(listed)).not.toContain("join_url");
    expect(JSON.stringify(listed)).not.toContain("pw1234");
    expect(await run(tools({ fetch }), "zoom_list_meetings", {})).toMatchObject({ meetings: [{ join_url: MEETING_BODY.join_url, password: "pw1234" }] });
  });

  it("refuses a readOnly, allowDelete or includeJoinSecrets that is not true or false, without echoing the value", async () => {
    const { fetch } = fakeFetch();
    for (const key of ["readOnly", "allowDelete", "includeJoinSecrets"] as const) {
      for (const value of ["true", "false", "secret-flag-value", 0, 1, null]) {
        const error = await failure(() => zoom.createZoomTools(Object.assign({ token: TOKEN, fetch }, { [key]: value }) as ZoomToolsOptions));
        expect(error).toBeInstanceOf(TypeError);
        expect(error.message).toBe(`createZoomTools: ${key} must be true or false.`);
        expect(error.message).not.toContain("secret-flag-value");
      }
    }
    const names = (options: object) => zoom.createZoomTools(Object.assign({ token: TOKEN, fetch }, options) as ZoomToolsOptions).map((tool) => tool.name);
    expect(names({ readOnly: undefined, allowDelete: undefined, includeJoinSecrets: undefined })).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
    expect(names({ readOnly: false, allowDelete: true, includeJoinSecrets: false })).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
  });

  it("a list that stops partway through a page returns that page's own cursor, so no record is skipped", async () => {
    const page = (index: number) => ({ json: { participants: [{ id: `p${index * 2}`, name: "a" }, { id: `p${index * 2 + 1}`, name: "b" }], next_page_token: `tok${index}` } });
    const limited = fakeFetch((_request, index) => page(index));
    const result = await run(tools({ fetch: limited.fetch, maxResults: 3 }), "zoom_get_meeting_participants", { meetingUuid: "u1" });
    expect(limited.requests[1]!.url.searchParams.get("next_page_token")).toBe("tok0");
    expect(result).toMatchObject({ participants: [{ id: "p0" }, { id: "p1" }, { id: "p2" }], truncated: true, nextPageToken: "tok0" });

    const first = fakeFetch(() => ({ json: { participants: [{ id: "q0" }, { id: "q1" }, { id: "q2" }], next_page_token: "after-first" } }));
    const head = await run(tools({ fetch: first.fetch, maxResults: 2 }), "zoom_get_meeting_participants", { meetingUuid: "u1" });
    expect(head).toMatchObject({ participants: [{ id: "q0" }, { id: "q1" }], truncated: true });
    expect(head).not.toHaveProperty("nextPageToken");
  });

  it("double-encodes a meeting UUID that starts with a slash or contains a double slash", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { participants: [] } }));
    const map = tools({ fetch });
    await run(map, "zoom_get_meeting_participants", { meetingUuid: "/abc==" });
    await run(map, "zoom_get_meeting_participants", { meetingUuid: "ab//c==" });
    await run(map, "zoom_get_meeting_participants", { meetingUuid: "plain+uuid/x=" });
    expect(requests[0]!.rawUrl).toContain("/past_meetings/%252Fabc%253D%253D/participants");
    expect(requests[1]!.rawUrl).toContain("/past_meetings/ab%252F%252Fc%253D%253D/participants");
    // A UUID with neither is encoded once.
    expect(requests[2]!.rawUrl).toContain("/past_meetings/plain%2Buuid%2Fx%3D/participants");
  });

  it("refuses an id or name that could change the request path, without calling the API", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const badMeetings: unknown[] = ["", "12345678", "123456789012", "12345678a", "123/456789", "../123456789", 81234567890, null, {}, "81234567890 "];
    for (const id of badMeetings) {
      for (const name of ["zoom_get_meeting", "zoom_delete_meeting"] as const) expect((await failure(run(map, name, { meetingId: id as string }))).code).toBe("invalid_input");
      expect((await failure(run(map, "zoom_update_meeting", { meetingId: id as string, topic: "x" }))).code).toBe("invalid_input");
    }
    for (const uuid of ["", "a b", "a?b", "a#b", "x".repeat(65), "a\\b", "..", ".", "a%2Fb", 7 as unknown as string]) {
      expect((await failure(run(map, "zoom_get_meeting_participants", { meetingUuid: uuid }))).code).toBe("invalid_input");
    }
    for (const userId of ["", "a/b", "..", "a?b", "a b", "x".repeat(129), "a%2Fb"]) {
      expect((await failure(run(map, "zoom_list_meetings", { userId }))).code).toBe("invalid_input");
      expect((await failure(run(map, "zoom_list_recordings", { userId }))).code).toBe("invalid_input");
    }
    expect((await failure(run(map, "zoom_list_meetings", { type: "everything" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "zoom_list_recordings", { from: "yesterday" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "zoom_create_meeting", { topic: "" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "zoom_create_meeting", { topic: "t", duration: 0 }))).code).toBe("invalid_input");
    expect((await failure(run(map, "zoom_create_meeting", { topic: "t", start_time: "tomorrow" }))).code).toBe("invalid_input");
    expect((await failure(run(map, "zoom_update_meeting", { meetingId: MEETING }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  it("create_meeting sends only allowlisted settings", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 201, json: MEETING_BODY }));
    const map = tools({ fetch });
    await run(map, "zoom_create_meeting", { topic: "Sync", settings: { host_video: true, waiting_room: true, auto_recording: "cloud", mute_upon_entry: false } });
    expect((requests[0]!.body as { settings: unknown }).settings).toEqual({ host_video: true, waiting_room: true, auto_recording: "cloud", mute_upon_entry: false });
    for (const settings of [{ alternative_hosts: "a@example.com" }, { host_video: "yes" }, { auto_recording: "everywhere" }, { join_before_host: true, registrants_email_notification: true }]) {
      expect((await failure(run(map, "zoom_create_meeting", { topic: "Sync", settings: settings as JsonObject }))).code).toBe("invalid_input");
    }
    expect((await failure(run(map, "zoom_create_meeting", { topic: "Sync", settings: Object.create({ host_video: true }) as JsonObject }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(1);
  });

  it("errors carry status and code only, never the message, body or token", async () => {
    const secret = "secret-message-about-meeting-Standup";
    const cases: Array<[number, unknown, string, string | undefined]> = [
      [401, { code: 124, message: secret }, "unauthorized", "124"],
      [403, { code: 4711, message: secret }, "forbidden", "4711"],
      [404, { code: 3001, message: secret }, "not_found", "3001"],
      [409, { code: 1010, message: secret }, "conflict", "1010"],
      [400, { code: "not a number " + secret, message: secret }, "http_error", undefined],
      [500, { message: secret }, "http_error", undefined]
    ];
    for (const [status, json, code, zoomCode] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json }));
      const error = await failure(run(tools({ fetch }), "zoom_get_meeting", { meetingId: MEETING }));
      expect(error).toBeInstanceOf(zoom.ZoomToolError);
      expect(error).toMatchObject({ code, status, zoomCode });
      expect(error.message).toContain(String(status));
      expect(error.message).not.toContain(secret);
      expect(error.message).not.toContain(TOKEN);
      expect(JSON.stringify(error)).not.toContain(secret);
    }
    const garbage = fakeFetch(() => ({ text: "<html>not json</html>" }));
    expect((await failure(run(tools({ fetch: garbage.fetch }), "zoom_get_meeting", { meetingId: MEETING }))).code).toBe("invalid_response");
    const dropped: ZoomFetch = async () => { throw new Error(`connect failed ${TOKEN}`); };
    expect((await failure(run(tools({ fetch: dropped }), "zoom_get_meeting", { meetingId: MEETING }))).message).not.toContain(TOKEN);
  });

  it("retries a 429 once with a capped Retry-After for reads and never retries a write on 5xx", async () => {
    vi.useFakeTimers();
    const ok = { json: MEETING_BODY };
    const limited = fakeFetch((_request, index) => index === 0 ? { status: 429, json: { code: 429 }, headers: { "retry-after": "2" } } : ok);
    const first = run(tools({ fetch: limited.fetch }), "zoom_get_meeting", { meetingId: MEETING });
    await vi.advanceTimersByTimeAsync(1900);
    expect(limited.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    await expect(first).resolves.toMatchObject({ topic: "Standup" });
    expect(limited.requests).toHaveLength(2);

    const huge = fakeFetch((_request, index) => index === 0 ? { status: 429, headers: { "retry-after": "99999" } } : ok);
    const second = run(tools({ fetch: huge.fetch }), "zoom_get_meeting", { meetingId: MEETING });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(huge.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_500);
    await expect(second).resolves.toMatchObject({ topic: "Standup" });

    const always = fakeFetch(() => ({ status: 429, headers: { "retry-after": "1" } }));
    const third = failure(run(tools({ fetch: always.fetch }), "zoom_get_meeting", { meetingId: MEETING }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await third).toMatchObject({ code: "rate_limited", status: 429 });
    expect(always.requests).toHaveLength(2);

    const write = fakeFetch(() => ({ status: 429, headers: { "retry-after": "1" } }));
    expect(await failure(run(tools({ fetch: write.fetch }), "zoom_create_meeting", { topic: "t" }))).toMatchObject({ code: "rate_limited" });
    expect(write.requests).toHaveLength(1);
    const broken = fakeFetch(() => ({ status: 503 }));
    expect(await failure(run(tools({ fetch: broken.fetch }), "zoom_delete_meeting", { meetingId: MEETING }))).toMatchObject({ code: "http_error", status: 503 });
    expect(broken.requests).toHaveLength(1);
  });

  it("asks getToken for the token on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: MEETING_BODY }));
    let count = 0;
    const map = new Map(zoom.createZoomTools({ getToken: async () => `fixture-token-${++count}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "zoom_get_meeting", { meetingId: MEETING });
    await run(map, "zoom_get_meeting", { meetingId: MEETING });
    expect(requests.map((request) => request.headers.Authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);
    const rejecting = new Map(zoom.createZoomTools({ getToken: async () => { throw new Error("boom-secret-detail"); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await failure(run(rejecting, "zoom_get_meeting", { meetingId: MEETING }));
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("boom-secret-detail");
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch();
    expect(() => zoom.createZoomTools(Object.create({ token: TOKEN, fetch }) as ZoomToolsOptions)).toThrow(TypeError);
    const inherited = Object.assign(Object.create({ readOnly: true, allowDelete: false, maxResults: 1, includeJoinSecrets: false }) as object, { token: TOKEN, fetch }) as ZoomToolsOptions;
    expect(zoom.createZoomTools(inherited).map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
    const map = tools({ fetch });
    expect((await failure(run(map, "zoom_get_meeting", Object.create({ meetingId: MEETING }) as JsonObject))).code).toBe("invalid_input");
    expect((await failure(run(map, "zoom_create_meeting", Object.create({ topic: "inherited" }) as JsonObject))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  function createModel() {
    return scriptedModel({ id: "zoom-model", turns: [
      { toolCalls: [{ id: "call-1", name: "zoom_create_meeting", arguments: { topic: "Standup" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Zoom is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 201, json: MEETING_BODY }));
    const model = createModel();
    const output = await runAgent({ name: "Scheduler", model: model.id, tools: zoom.createZoomTools({ token: TOKEN, fetch }) }, "Schedule it.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "zoom_create_meeting", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
    const approvedModel = createModel();
    const approved = await runAgent({ name: "Scheduler", model: approvedModel.id, tools: zoom.createZoomTools({ token: TOKEN, fetch }) }, "Schedule it.", {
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
    const error = await failure(run(tools({ fetch }), "zoom_get_meeting", { meetingId: MEETING }, { signal: controller.signal } as ToolExecutionContext));
    expect(error.code).toBe("aborted");
    expect(requests).toHaveLength(0);
  });
});
