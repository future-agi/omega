import { describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import { docxPackage, paragraph } from "../office-package.fixture.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type { Microsoft365ToolsOptions } from "./microsoft-365.js";

// Loaded per test, so each test fails by name (not the whole file at import) while the module does not exist yet.
const load = () => import("./microsoft-365.js");

const TOKEN = "fixture-graph-token";
const BASE = "https://graph.microsoft.com/v1.0";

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
    const request: Recorded = { method: init?.method ?? "GET", url: String(input), headers, body: typeof init?.body === "string" ? init.body : undefined };
    calls.push(request);
    if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
    return responder(request);
  };
  return { fetch: fetchImpl as typeof fetch, calls };
}

function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });
}

const context = {} as ToolExecutionContext;

async function toolsWith(responder: Responder, extra: Partial<Microsoft365ToolsOptions> = {}) {
  const { createMicrosoft365Tools } = await load();
  const fake = fakeFetch(responder);
  const tools = createMicrosoft365Tools({ accessToken: TOKEN, fetch: fake.fetch, allowSend: true, ...extra });
  const byName = (name: string): ToolDefinition => {
    const found = tools.find((tool) => tool.name === name);
    if (found === undefined) throw new Error(`no tool ${name}`);
    return found;
  };
  return { tools, byName, calls: fake.calls };
}

const run = (tool: ToolDefinition, input: JsonObject, ctx: ToolExecutionContext = context) => tool.execute(input, ctx);

describe("createMicrosoft365Tools: the tool set and its annotations", () => {
  it("returns every tool including outlook_send_draft by default, and omits it with allowSend false", async () => {
    const { createMicrosoft365Tools, MICROSOFT_365_TOOL_NAMES } = await load();
    const names = createMicrosoft365Tools({ accessToken: TOKEN }).map((tool) => tool.name);
    expect(names).toEqual([...MICROSOFT_365_TOOL_NAMES]);
    expect(names).toHaveLength(10);
    const withoutSend = createMicrosoft365Tools({ accessToken: TOKEN, allowSend: false }).map((tool) => tool.name);
    expect(withoutSend).toEqual(MICROSOFT_365_TOOL_NAMES.filter((name) => name !== "outlook_send_draft"));
    expect(withoutSend).not.toContain("outlook_send_draft");
  });

  it("marks read tools readOnly and low risk, and write tools destructive and high risk, never approval never", async () => {
    const { tools } = await toolsWith(() => json({}));
    const reads = ["outlook_search_messages", "outlook_get_message", "calendar_list_events", "onedrive_search_files", "onedrive_get_file_text", "teams_list_channel_messages"];
    const writes = ["outlook_create_draft", "outlook_send_draft", "calendar_create_event", "teams_post_channel_message"];
    for (const tool of tools) {
      expect(tool.annotations?.openWorld).toBe(true);
      expect(tool.annotations?.auth?.[0]?.type).toBe("oauth2");
      if (reads.includes(tool.name)) {
        expect(tool.annotations).toMatchObject({ readOnly: true, risk: "low" });
        expect(tool.annotations?.destructive).not.toBe(true);
      } else {
        expect(writes).toContain(tool.name);
        expect(tool.annotations).toMatchObject({ destructive: true, risk: "high" });
        expect(tool.annotations?.readOnly).not.toBe(true);
      }
      expect(JSON.stringify(tool)).not.toContain("\"never\"");
    }
    expect(tools.map((tool) => tool.name).sort()).toEqual([...reads, ...writes].sort());
  });

  it("picks a subset in the default order, and refuses an unknown name or a send with allowSend false", async () => {
    const { createMicrosoft365Tools } = await load();
    const some = createMicrosoft365Tools({ accessToken: TOKEN, tools: ["calendar_list_events", "outlook_get_message"] });
    expect(some.map((tool) => tool.name)).toEqual(["outlook_get_message", "calendar_list_events"]);
    expect(() => createMicrosoft365Tools({ accessToken: TOKEN, tools: ["nope" as never] })).toThrow(TypeError);
    expect(createMicrosoft365Tools({ accessToken: TOKEN, tools: ["outlook_send_draft"] }).map((tool) => tool.name)).toEqual(["outlook_send_draft"]);
    expect(() => createMicrosoft365Tools({ accessToken: TOKEN, allowSend: false, tools: ["outlook_send_draft"] })).toThrow(/allowSend/);
  });

  it("validates the options when the tools are built", async () => {
    const { createMicrosoft365Tools } = await load();
    expect(() => createMicrosoft365Tools({})).toThrow(TypeError);
    expect(() => createMicrosoft365Tools({ accessToken: TOKEN, getAccessToken: () => TOKEN })).toThrow(TypeError);
    expect(() => createMicrosoft365Tools({ accessToken: "has space" })).toThrow(TypeError);
    expect(() => createMicrosoft365Tools({ accessToken: TOKEN, timeoutMs: 0 })).toThrow(RangeError);
    expect(() => createMicrosoft365Tools({ accessToken: TOKEN, maxPages: 11 })).toThrow(RangeError);
    for (const baseUrl of ["http://graph.microsoft.com/v1.0", "https://user:pw@graph.microsoft.com/v1.0", "https://graph.microsoft.com/v1.0?x=1", "https://graph.microsoft.com/v1.0#f", "not a url"]) {
      expect(() => createMicrosoft365Tools({ accessToken: TOKEN, baseUrl }), baseUrl).toThrow(TypeError);
    }
    expect(createMicrosoft365Tools({ accessToken: TOKEN, baseUrl: "https://graph.microsoft.us/v1.0/" })).toHaveLength(10);
  });

  it("does not read options, or tool input, from a polluted Object.prototype", async () => {
    const { createMicrosoft365Tools } = await load();
    const proto = Object.prototype as Record<string, unknown>;
    proto.allowSend = false;
    proto.accessToken = "polluted-token";
    proto.baseUrl = "https://evil.example/v1.0";
    try {
      expect(() => createMicrosoft365Tools({})).toThrow(TypeError);
      const fake = fakeFetch(() => json({ value: [] }));
      const tools = createMicrosoft365Tools({ getAccessToken: () => TOKEN, fetch: fake.fetch });
      expect(tools.map((tool) => tool.name)).toContain("outlook_send_draft");
      proto.query = "polluted";
      await tools.find((tool) => tool.name === "outlook_search_messages")!.execute({}, context);
      expect(fake.calls[0]!.url.startsWith(`${BASE}/me/messages?`)).toBe(true);
      expect(new URL(fake.calls[0]!.url).searchParams.has("$search")).toBe(false);
      expect(fake.calls[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    } finally {
      delete proto.allowSend;
      delete proto.accessToken;
      delete proto.baseUrl;
      delete proto.query;
    }
  });
});

describe("outlook_search_messages", () => {
  const page = { value: [{
    id: "AAMk1", conversationId: "conv1", subject: "Plan", from: { emailAddress: { name: "Alice", address: "alice@example.com" } },
    toRecipients: [{ emailAddress: { address: "bob@example.com" } }], receivedDateTime: "2026-03-01T10:00:00Z", isRead: false,
    hasAttachments: true, bodyPreview: "The plan is ready.", webLink: "https://outlook.example/1", extra: "dropped"
  }] };

  it("sends $search with a capped $top and the selected fields, and projects the messages", async () => {
    const { byName, calls } = await toolsWith(() => json(page));
    const result = await run(byName("outlook_search_messages"), { query: "from:alice", maxResults: 5 });
    const url = new URL(calls[0]!.url);
    expect(`${url.origin}${url.pathname}`).toBe(`${BASE}/me/messages`);
    expect(url.searchParams.get("$search")).toBe("\"from:alice\"");
    expect(url.searchParams.get("$top")).toBe("5");
    expect(url.searchParams.get("$select")).toContain("bodyPreview");
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(result).toEqual({ messages: [{
      id: "AAMk1", conversationId: "conv1", subject: "Plan", from: "Alice <alice@example.com>", to: ["bob@example.com"],
      receivedDateTime: "2026-03-01T10:00:00Z", isRead: false, hasAttachments: true, bodyPreview: "The plan is ready.", webLink: "https://outlook.example/1"
    }] });
  });

  it("uses $filter, or the newest first with neither, and refuses both together", async () => {
    const { byName, calls } = await toolsWith(() => json({ value: [] }));
    await run(byName("outlook_search_messages"), { filter: "isRead eq false" });
    expect(new URL(calls[0]!.url).searchParams.get("$filter")).toBe("isRead eq false");
    await run(byName("outlook_search_messages"), {});
    expect(new URL(calls[1]!.url).searchParams.get("$orderby")).toBe("receivedDateTime desc");
    expect(new URL(calls[1]!.url).searchParams.get("$top")).toBe("10");
    await expect(run(byName("outlook_search_messages"), { query: "a", filter: "b" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(calls).toHaveLength(2);
  });

  it("refuses a maxResults over the cap before any request", async () => {
    const { byName, calls } = await toolsWith(() => json({ value: [] }));
    await expect(run(byName("outlook_search_messages"), { query: "a", maxResults: 26 })).rejects.toMatchObject({ code: "invalid_input" });
    expect(calls).toHaveLength(0);
  });

  it("follows @odata.nextLink on the Graph origin until it has enough, within the page cap", async () => {
    const item = (id: string) => ({ id });
    const { byName, calls } = await toolsWith((request) => request.url.includes("skip=2")
      ? json({ value: [item("c"), item("d")], "@odata.nextLink": `${BASE}/me/messages?skip=4` })
      : request.url.includes("skip=4") ? json({ value: [item("e")] })
        : json({ value: [item("a"), item("b")], "@odata.nextLink": `${BASE}/me/messages?skip=2` }));
    const result = await run(byName("outlook_search_messages"), { query: "x", maxResults: 5 }) as { messages: { id: string }[] };
    expect(result.messages.map((message) => message.id)).toEqual(["a", "b", "c", "d", "e"]);
    expect(calls).toHaveLength(3);
    const capped = await toolsWith((request) => json({ value: [item("x")], "@odata.nextLink": `${BASE}/me/messages?skip=${request.url.length}` }), { maxPages: 2 });
    const short = await run(capped.byName("outlook_search_messages"), { query: "x", maxResults: 10 }) as { messages: unknown[]; truncated?: boolean };
    expect(capped.calls).toHaveLength(2);
    expect(short).toMatchObject({ truncated: true });
    expect(short.messages).toHaveLength(2);
  });

  it("refuses a next link on another origin or outside the base path, and never sends the token there", async () => {
    for (const link of ["https://evil.example/v1.0/me/messages?skip=2", "http://graph.microsoft.com/v1.0/me/messages", "https://graph.microsoft.com/beta/me/messages", "https://graph.microsoft.com.evil.example/v1.0/x"]) {
      const { byName, calls } = await toolsWith(() => json({ value: [{ id: "a" }], "@odata.nextLink": link }));
      await expect(run(byName("outlook_search_messages"), { query: "x", maxResults: 5 }), link).rejects.toMatchObject({ code: "unsafe_next_link" });
      expect(calls).toHaveLength(1);
    }
  });
});

describe("outlook_get_message", () => {
  const message = (body: JsonObject) => ({
    id: "AAMk1", subject: "Hi", from: { emailAddress: { address: "alice@example.com" } }, toRecipients: [], ccRecipients: [{ emailAddress: { address: "c@example.com" } }],
    receivedDateTime: "2026-03-01T10:00:00Z", hasAttachments: false, internetMessageId: "<id@example.com>", body
  });

  it("encodes the id in the path and converts an HTML body to text", async () => {
    const html = "<html><head><style>p{color:red}</style></head><body><p>Hello &amp; welcome&nbsp;<b>Bob</b></p><script>alert(1)</script><div>Line two<br>Line three &#65;&#x42; &unknown;</div><!-- hidden --></body></html>";
    const { byName, calls } = await toolsWith(() => json(message({ contentType: "html", content: html })));
    const result = await run(byName("outlook_get_message"), { messageId: "AAMk=1-_" }) as JsonObject;
    expect(new URL(calls[0]!.url).pathname).toBe("/v1.0/me/messages/AAMk%3D1-_");
    expect(result.body).toBe("Hello & welcome Bob\n\nLine two\nLine three AB &unknown;");
    expect(result).toMatchObject({ id: "AAMk1", subject: "Hi", from: "alice@example.com", cc: ["c@example.com"], internetMessageId: "<id@example.com>" });
    expect(result).not.toHaveProperty("truncated");
  });

  it("returns a text body as it is, and cuts a long body at maxBodyChars with truncated", async () => {
    const { byName } = await toolsWith(() => json(message({ contentType: "text", content: "x".repeat(50) })), { maxBodyChars: 20 });
    const result = await run(byName("outlook_get_message"), { messageId: "m1" }) as JsonObject;
    expect(result.body).toBe("x".repeat(20));
    expect(result.truncated).toBe(true);
  });

  // A ratio of two wall-clock times: on a busy 4-core runner all three attempts on the million-character body are sometimes
  // slowed past 15x, against a median of 10x. htmlToText is a pure function, so a retry repeats the same work, and the
  // quadratic scan this guards against (100x) fails every attempt.
  it("converts a very large HTML body in linear time", { retry: 2 }, async () => {
    const { htmlToText } = await load();
    const time = (input: string): number => {
      htmlToText(input.slice(0, 1000)); // warm up
      let best = Infinity;
      for (let attempt = 0; attempt < 3; attempt++) {
        const started = performance.now();
        htmlToText(input);
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    // An "&" with no ";" after it made each "&" scan to the end of the body: ten times the input took a hundred times as long.
    const small = time("&".repeat(100_000)), large = time("&".repeat(1_000_000));
    expect(large).toBeLessThan(Math.max(small, 1) * 15);
    expect(large).toBeLessThan(2000);
    const started = performance.now();
    htmlToText("<script>".repeat(100_000));
    htmlToText("&#".repeat(200_000));
    htmlToText("<".repeat(200_000) + "<!--".repeat(50_000) + "<p".repeat(100_000));
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("still decodes entities within their short reach and leaves a bare ampersand as written", async () => {
    const { htmlToText } = await load();
    expect(htmlToText("<p>a &amp; b &lt;c&gt; &#65; &#x42; &unknown; AT&T &</p>")).toBe("a & b <c> A B &unknown; AT&T &");
    expect(htmlToText(`${"&".repeat(50)}amp;`)).toBe(`${"&".repeat(49)}&`);
  });

  it("keeps a less-than sign that does not start a tag", async () => {
    const { htmlToText } = await load();
    expect(htmlToText("<p>if a < b then c > d</p>")).toBe("if a < b then c > d");
    expect(htmlToText("<p>1<2 and 3<4</p>")).toBe("1<2 and 3<4");
  });

  it("refuses an id that is not a plain id, with no request", async () => {
    const { byName, calls } = await toolsWith(() => json({}));
    for (const messageId of ["", "..", ".", "a/b", "a?b", "a b", "a%2Fb", "x".repeat(513), 5 as never]) {
      await expect(run(byName("outlook_get_message"), { messageId }), String(messageId)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(calls).toHaveLength(0);
  });
});

describe("outlook_create_draft and outlook_send_draft", () => {
  it("creates a plain-text draft with recipients and never sends", async () => {
    const { byName, calls } = await toolsWith(() => json({ id: "D1", conversationId: "c1", webLink: "https://outlook.example/d1" }, 201));
    const result = await run(byName("outlook_create_draft"), { to: ["alice@example.com"], cc: ["c@example.com"], bcc: ["b@example.com"], subject: "Hello", body: "Hi Alice" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe(`${BASE}/me/messages`);
    expect(calls[0]!.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      subject: "Hello", body: { contentType: "Text", content: "Hi Alice" },
      toRecipients: [{ emailAddress: { address: "alice@example.com" } }],
      ccRecipients: [{ emailAddress: { address: "c@example.com" } }],
      bccRecipients: [{ emailAddress: { address: "b@example.com" } }]
    });
    expect(result).toEqual({ draftId: "D1", conversationId: "c1", webLink: "https://outlook.example/d1" });
  });

  it("refuses a bad recipient or a subject with a line break, with no request", async () => {
    const { byName, calls } = await toolsWith(() => json({}));
    const base = { to: ["alice@example.com"], subject: "s", body: "b" };
    for (const bad of [{ to: [] }, { to: ["no-at-sign"] }, { to: ["a@example.com, b@example.com"] }, { to: ["a@example.com\r\nBcc: x@example.com"] }, { to: ["Alice <a@example.com>"] }, { subject: "a\nb" }, { cc: "x@example.com" }]) {
      await expect(run(byName("outlook_create_draft"), { ...base, ...bad } as JsonObject), JSON.stringify(bad)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(calls).toHaveLength(0);
  });

  it("sends a draft by id with an empty body and accepts Graph's 202", async () => {
    const { byName, calls } = await toolsWith(() => new Response(null, { status: 202 }));
    const result = await run(byName("outlook_send_draft"), { draftId: "D=1" });
    expect(calls[0]).toMatchObject({ method: "POST", url: `${BASE}/me/messages/D%3D1/send` });
    expect(result).toEqual({ sent: true, draftId: "D=1" });
  });
});

describe("calendar tools", () => {
  it("lists a window with calendarView, capped and projected", async () => {
    const { byName, calls } = await toolsWith(() => json({ value: [{
      id: "E1", subject: "Standup", start: { dateTime: "2026-03-02T09:00:00.0000000", timeZone: "UTC" }, end: { dateTime: "2026-03-02T09:15:00.0000000", timeZone: "UTC" },
      isAllDay: false, location: { displayName: "Room 1" }, organizer: { emailAddress: { name: "Alice", address: "alice@example.com" } }, webLink: "https://outlook.example/e1", attendees: ["dropped"]
    }] }));
    const result = await run(byName("calendar_list_events"), { start: "2026-03-02T00:00:00Z", end: "2026-03-03T00:00:00Z", maxResults: 10 });
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/v1.0/me/calendarView");
    expect(url.searchParams.get("startDateTime")).toBe("2026-03-02T00:00:00Z");
    expect(url.searchParams.get("endDateTime")).toBe("2026-03-03T00:00:00Z");
    expect(url.searchParams.get("$top")).toBe("10");
    expect(result).toEqual({ events: [{
      id: "E1", subject: "Standup", start: { dateTime: "2026-03-02T09:00:00.0000000", timeZone: "UTC" }, end: { dateTime: "2026-03-02T09:15:00.0000000", timeZone: "UTC" },
      isAllDay: false, location: "Room 1", organizer: "Alice <alice@example.com>", webLink: "https://outlook.example/e1"
    }] });
  });

  it("refuses a bad window with no request", async () => {
    const { byName, calls } = await toolsWith(() => json({ value: [] }));
    for (const bad of [{ start: "soon", end: "2026-03-03T00:00:00Z" }, { start: "2026-03-03T00:00:00Z", end: "2026-03-02T00:00:00Z" }, { start: "2026-03-02T00:00:00Z&$top=1", end: "2026-03-03T00:00:00Z" }, { start: "2026-03-02T00:00:00Z", end: "2026-03-03T00:00:00Z", maxResults: 51 }]) {
      await expect(run(byName("calendar_list_events"), bad as JsonObject), JSON.stringify(bad)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(calls).toHaveLength(0);
  });

  it("creates an event with a time zone, attendees and a location", async () => {
    const { byName, calls } = await toolsWith(() => json({ id: "E2", webLink: "https://outlook.example/e2" }, 201));
    const result = await run(byName("calendar_create_event"), {
      subject: "Review", start: "2026-03-02T15:00:00", end: "2026-03-02T16:00:00", timeZone: "Pacific Standard Time", body: "Agenda", location: "Room 2", attendees: ["alice@example.com"]
    });
    expect(calls[0]).toMatchObject({ method: "POST", url: `${BASE}/me/events` });
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      subject: "Review", start: { dateTime: "2026-03-02T15:00:00", timeZone: "Pacific Standard Time" }, end: { dateTime: "2026-03-02T16:00:00", timeZone: "Pacific Standard Time" },
      body: { contentType: "Text", content: "Agenda" }, location: { displayName: "Room 2" }, attendees: [{ emailAddress: { address: "alice@example.com" }, type: "required" }]
    });
    expect(result).toEqual({ eventId: "E2", webLink: "https://outlook.example/e2" });
  });

  it("defaults the zone to UTC and refuses an end before the start or a bad zone", async () => {
    const { byName, calls } = await toolsWith(() => json({ id: "E3" }, 201));
    await run(byName("calendar_create_event"), { subject: "A", start: "2026-03-02T15:00:00", end: "2026-03-02T16:00:00" });
    expect(JSON.parse(calls[0]!.body!).start.timeZone).toBe("UTC");
    await expect(run(byName("calendar_create_event"), { subject: "A", start: "2026-03-02T16:00:00", end: "2026-03-02T15:00:00" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(byName("calendar_create_event"), { subject: "A", start: "2026-03-02T15:00:00", end: "2026-03-02T16:00:00", timeZone: "UTC\n" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(calls).toHaveLength(1);
  });
});

describe("OneDrive tools", () => {
  const item = (extra: JsonObject = {}) => ({ id: "F1", name: "notes.txt", size: 12, lastModifiedDateTime: "2026-03-01T10:00:00Z", webUrl: "https://onedrive.example/f1", file: { mimeType: "text/plain" }, ...extra });

  it("searches with the query quoted and escaped in the OData path, and projects items", async () => {
    const { byName, calls } = await toolsWith(() => json({ value: [item(), { id: "D1", name: "Docs", folder: { childCount: 3 } }] }));
    const result = await run(byName("onedrive_search_files"), { query: "O'Brien report/2026", maxResults: 5 });
    expect(calls[0]!.url.startsWith(`${BASE}/me/drive/root/search(q='O''Brien%20report%2F2026')?`)).toBe(true);
    expect(new URL(calls[0]!.url).searchParams.get("$top")).toBe("5");
    expect(result).toEqual({ files: [
      { itemId: "F1", name: "notes.txt", kind: "file", mimeType: "text/plain", size: 12, lastModifiedDateTime: "2026-03-01T10:00:00Z", webUrl: "https://onedrive.example/f1" },
      { itemId: "D1", name: "Docs", kind: "folder" }
    ] });
  });

  it("reads a text file's content up to the byte cap", async () => {
    const { byName, calls } = await toolsWith((request) => request.url.endsWith("/content") ? new Response("hello world, this is long", { status: 200 }) : json(item()), { maxFileBytes: 11 });
    const result = await run(byName("onedrive_get_file_text"), { itemId: "F1" }) as JsonObject;
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual(["/v1.0/me/drive/items/F1", "/v1.0/me/drive/items/F1/content"]);
    expect(result).toMatchObject({ itemId: "F1", textIncluded: true, text: "hello world", truncated: true });
  });

  it("extracts the text of a .docx file with the core document helpers", async () => {
    const { byName } = await toolsWith((request) => request.url.endsWith("/content") ? new Response(docxPackage({ body: paragraph("Quarterly plan") }), { status: 200 }) : json(item({ name: "Plan.docx", file: { mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" } })));
    const result = await run(byName("onedrive_get_file_text"), { itemId: "F1" }) as JsonObject;
    expect(result).toMatchObject({ name: "Plan.docx", textIncluded: true });
    expect(String(result.text)).toContain("Quarterly plan");
  });

  it("returns details without text for a binary file, a folder, or a file that is not an Office package, and fetches no content", async () => {
    const binary = await toolsWith(() => json(item({ name: "pic.png", file: { mimeType: "image/png" } })));
    expect(await run(binary.byName("onedrive_get_file_text"), { itemId: "F1" })).toMatchObject({ name: "pic.png", textIncluded: false });
    expect(binary.calls).toHaveLength(1);
    const folder = await toolsWith(() => json({ id: "D1", name: "Docs", folder: {} }));
    expect(await run(folder.byName("onedrive_get_file_text"), { itemId: "D1" })).toMatchObject({ textIncluded: false });
    const fake = await toolsWith((request) => request.url.endsWith("/content") ? new Response("not a zip", { status: 200 }) : json(item({ name: "Fake.docx", file: { mimeType: "application/octet-stream" } })));
    expect(await run(fake.byName("onedrive_get_file_text"), { itemId: "F1" })).toMatchObject({ textIncluded: false });
  });
});

describe("Teams tools", () => {
  it("lists channel messages, converting HTML and cutting long text", async () => {
    const { byName, calls } = await toolsWith(() => json({ value: [
      { id: "1", createdDateTime: "2026-03-01T10:00:00Z", from: { user: { displayName: "Alice" } }, body: { contentType: "html", content: "<p>Ship it &amp; go</p>" }, webUrl: "https://teams.example/1" },
      { id: "2", body: { contentType: "text", content: "y".repeat(5000) } }
    ] }));
    const result = await run(byName("teams_list_channel_messages"), { teamId: "team-1", channelId: "19:abc@thread.tacv2", maxResults: 2 }) as { messages: JsonObject[] };
    expect(new URL(calls[0]!.url).pathname).toBe("/v1.0/teams/team-1/channels/19%3Aabc%40thread.tacv2/messages");
    expect(new URL(calls[0]!.url).searchParams.get("$top")).toBe("2");
    expect(result.messages[0]).toEqual({ id: "1", createdDateTime: "2026-03-01T10:00:00Z", from: "Alice", text: "Ship it & go", webUrl: "https://teams.example/1" });
    expect((result.messages[1]!.text as string).length).toBe(4000);
    expect(result.messages[1]!.truncated).toBe(true);
  });

  it("posts a text message to the channel", async () => {
    const { byName, calls } = await toolsWith(() => json({ id: "M1", webUrl: "https://teams.example/m1" }, 201));
    const result = await run(byName("teams_post_channel_message"), { teamId: "team-1", channelId: "19:abc@thread.tacv2", content: "Hello team" });
    expect(calls[0]).toMatchObject({ method: "POST", url: `${BASE}/teams/team-1/channels/19%3Aabc%40thread.tacv2/messages` });
    expect(JSON.parse(calls[0]!.body!)).toEqual({ body: { contentType: "text", content: "Hello team" } });
    expect(result).toEqual({ messageId: "M1", webUrl: "https://teams.example/m1" });
  });

  it("refuses an empty message or a bad id, with no request", async () => {
    const { byName, calls } = await toolsWith(() => json({}));
    await expect(run(byName("teams_post_channel_message"), { teamId: "t", channelId: "c", content: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(byName("teams_list_channel_messages"), { teamId: "../x", channelId: "c" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(calls).toHaveLength(0);
  });
});

describe("the base URL", () => {
  it("sends every request under a national cloud base URL", async () => {
    const { byName, calls } = await toolsWith(() => json({ value: [] }), { baseUrl: "https://graph.microsoft.us/v1.0/" });
    await run(byName("outlook_search_messages"), { query: "a" });
    expect(calls[0]!.url.startsWith("https://graph.microsoft.us/v1.0/me/messages?")).toBe(true);
  });

  it("accepts a next link under that base only", async () => {
    const { byName, calls } = await toolsWith((request) => request.url.includes("skip") ? json({ value: [{ id: "b" }] }) : json({ value: [{ id: "a" }], "@odata.nextLink": "https://graph.microsoft.us/v1.0/me/messages?skip=1" }), { baseUrl: "https://graph.microsoft.us/v1.0" });
    const result = await run(byName("outlook_search_messages"), { query: "a", maxResults: 2 }) as { messages: unknown[] };
    expect(result.messages).toHaveLength(2);
    expect(calls).toHaveLength(2);
    const other = await toolsWith(() => json({ value: [{ id: "a" }], "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages?skip=1" }), { baseUrl: "https://graph.microsoft.us/v1.0" });
    await expect(run(other.byName("outlook_search_messages"), { query: "a", maxResults: 2 })).rejects.toMatchObject({ code: "unsafe_next_link" });
  });
});

describe("retry, errors and the token", () => {
  it("honours Retry-After once for 429 and 503, then fails", async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const { byName, calls } = await toolsWith(() => (++attempts === 1 ? json({ error: { code: "TooManyRequests" } }, 429, { "retry-after": "2" }) : json({ value: [] })));
      const pending = run(byName("outlook_search_messages"), { query: "a" });
      await vi.advanceTimersByTimeAsync(2000);
      expect(await pending).toEqual({ messages: [] });
      expect(calls).toHaveLength(2);
      const again = await toolsWith(() => json({ error: { code: "serviceNotAvailable" } }, 503, { "retry-after": "1" }));
      const second = run(again.byName("outlook_search_messages"), { query: "a" });
      const settled = expect(second).rejects.toMatchObject({ status: 503, code: "serviceNotAvailable" });
      await vi.advanceTimersByTimeAsync(5000);
      await settled;
      expect(again.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry when Retry-After is over the cap, absent or not a number", async () => {
    for (const header of [{ "retry-after": "3600" }, {}, { "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }]) {
      const { byName, calls } = await toolsWith(() => json({ error: { code: "TooManyRequests" } }, 429, header));
      await expect(run(byName("outlook_search_messages"), { query: "a" })).rejects.toMatchObject({ status: 429, code: "TooManyRequests" });
      expect(calls).toHaveLength(1);
    }
  });

  it("fails with the status and Graph's error code only, never the message, the body or the token", async () => {
    const { byName } = await toolsWith(() => json({ error: { code: "ErrorItemNotFound", message: `secret detail ${TOKEN}` }, details: "private" }, 404));
    const error = await run(byName("outlook_get_message"), { messageId: "m1" }).catch((caught: unknown) => caught as Error);
    const { Microsoft365Error } = await load();
    expect(error).toBeInstanceOf(Microsoft365Error);
    expect(error).toMatchObject({ service: "outlook", status: 404, code: "ErrorItemNotFound", name: "Microsoft365Error" });
    expect(`${error.message}${error.stack}${JSON.stringify(error)}`).not.toMatch(/secret detail|private|fixture-graph-token/);
    const odd = await toolsWith(() => new Response("<html>nope</html>", { status: 502 }));
    await expect(run(odd.byName("outlook_get_message"), { messageId: "m1" })).rejects.toMatchObject({ status: 502, code: "http_error" });
    const hostile = await toolsWith(() => json({ error: { code: "bad code with spaces\nand lines" } }, 400));
    await expect(run(hostile.byName("outlook_get_message"), { messageId: "m1" })).rejects.toMatchObject({ status: 400, code: "http_error" });
  });

  it("sends the token only in the Authorization header, and calls getAccessToken before each request", async () => {
    const getAccessToken = vi.fn(() => TOKEN);
    const { byName, calls } = await toolsWith(() => json({ value: [] }), { accessToken: undefined, getAccessToken } as Partial<Microsoft365ToolsOptions>);
    await run(byName("outlook_search_messages"), { query: "a" });
    await run(byName("outlook_search_messages"), { query: "b" });
    expect(getAccessToken).toHaveBeenCalledTimes(2);
    for (const call of calls) {
      expect(call.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(call.url).not.toContain(TOKEN);
      expect(call.body ?? "").not.toContain(TOKEN);
    }
  });

  it("reports token_unavailable without passing the thrown error on, and invalid_token for a bad token", async () => {
    const down = await toolsWith(() => json({}), { accessToken: undefined, getAccessToken: () => { throw new Error(`refresh failed for ${TOKEN}`); } } as Partial<Microsoft365ToolsOptions>);
    const error = await run(down.byName("outlook_search_messages"), { query: "a" }).catch((caught: unknown) => caught as Error);
    expect(error).toMatchObject({ code: "token_unavailable", status: 0 });
    expect(`${error.message}${error.stack}`).not.toContain(TOKEN);
    const bad = await toolsWith(() => json({}), { accessToken: undefined, getAccessToken: () => "has a space" } as Partial<Microsoft365ToolsOptions>);
    await expect(run(bad.byName("outlook_search_messages"), { query: "a" })).rejects.toMatchObject({ code: "invalid_token" });
    expect(down.calls).toHaveLength(0);
    expect(bad.calls).toHaveLength(0);
  });

  it("fails a network error, a malformed body and an oversized body with their own codes", async () => {
    const network = await toolsWith(() => { throw new Error(`socket closed ${TOKEN}`); });
    const failed = await run(network.byName("outlook_search_messages"), { query: "a" }).catch((caught: unknown) => caught as Error);
    expect(failed).toMatchObject({ code: "network" });
    expect(failed.message).not.toContain(TOKEN);
    const garbled = await toolsWith(() => new Response("not json", { status: 200 }));
    await expect(run(garbled.byName("outlook_search_messages"), { query: "a" })).rejects.toMatchObject({ code: "invalid_response" });
    const huge = await toolsWith(() => new Response("{\"value\":[\"" + "x".repeat(4_100_000) + "\"]}", { status: 200 }));
    await expect(run(huge.byName("outlook_search_messages"), { query: "a" })).rejects.toMatchObject({ code: "response_too_large" });
  });

  it("returns whole items marked truncated when a list response passes the 4 MB cap", async () => {
    const item = (index: number) => ({ id: `m${index}`, subject: `Re: "quoted" {braces} } ] \\ ${index}`, bodyPreview: "x".repeat(250_000) });
    const body = JSON.stringify({ "@odata.context": "https://graph.microsoft.com/v1.0/$metadata#messages", value: Array.from({ length: 30 }, (_, index) => item(index)), "@odata.nextLink": `${BASE}/me/messages?skip=30` });
    expect(body.length).toBeGreaterThan(4_000_000);
    const { byName, calls } = await toolsWith(() => new Response(body, { status: 200 }));
    const result = await run(byName("outlook_search_messages"), { query: "a", maxResults: 25 }) as { messages: { id: string; subject: string; bodyPreview: string }[]; truncated?: boolean };
    expect(result.truncated).toBe(true);
    expect(result.messages.length).toBeGreaterThan(10);
    expect(result.messages.length).toBeLessThan(25);
    result.messages.forEach((message, index) => {
      expect(message.id).toBe(`m${index}`);
      expect(message.subject).toBe(item(index).subject);
      expect(message.bodyPreview).toHaveLength(250_000);
    });
    expect(calls).toHaveLength(1); // the cut-off next link is not followed
  });

  it("still fails with response_too_large when not even one whole item fits under the cap", async () => {
    const { byName } = await toolsWith(() => new Response(JSON.stringify({ value: [{ id: "m0", bodyPreview: "x".repeat(4_100_000) }] }), { status: 200 }));
    await expect(run(byName("outlook_search_messages"), { query: "a" })).rejects.toMatchObject({ code: "response_too_large" });
  });

  it("does not retry a write on 503, and still retries one on 429", async () => {
    vi.useFakeTimers();
    try {
      const busy = await toolsWith(() => json({ error: { code: "serviceNotAvailable" } }, 503, { "retry-after": "1" }));
      const write = run(busy.byName("outlook_create_draft"), { to: ["alice@example.com"], subject: "Hello", body: "Hi" });
      const settled = expect(write).rejects.toMatchObject({ status: 503, code: "serviceNotAvailable" });
      await vi.advanceTimersByTimeAsync(5000);
      await settled;
      expect(busy.calls).toHaveLength(1);
      let attempts = 0;
      const throttled = await toolsWith(() => (++attempts === 1 ? json({ error: { code: "TooManyRequests" } }, 429, { "retry-after": "1" }) : json({ id: "D1" }, 201)));
      const again = run(throttled.byName("outlook_create_draft"), { to: ["alice@example.com"], subject: "Hello", body: "Hi" });
      await vi.advanceTimersByTimeAsync(2000);
      await again;
      expect(throttled.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("times out, and stops when the run is cancelled, without waiting for a fetch that ignores the signal", async () => {
    const { createMicrosoft365Tools } = await load();
    const stuck = (() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    const tool = createMicrosoft365Tools({ accessToken: TOKEN, fetch: stuck, timeoutMs: 50, tools: ["outlook_search_messages"] })[0]!;
    await expect(run(tool, { query: "a" })).rejects.toMatchObject({ code: "timeout" });
    const controller = new AbortController();
    const slow = createMicrosoft365Tools({ accessToken: TOKEN, fetch: stuck, tools: ["outlook_search_messages"] })[0]!;
    const pending = run(slow, { query: "a" }, { signal: controller.signal } as unknown as ToolExecutionContext);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
  });
});

describe("in a run", () => {
  function draftModel() {
    return scriptedModel({ id: "m365-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "outlook_create_draft", arguments: { to: ["alice@example.com"], subject: "Hi", body: "Hello" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Graph is never called", async () => {
    const { createMicrosoft365Tools } = await load();
    const { fetch, calls } = fakeFetch(() => json({ id: "D1" }, 201));
    const model = draftModel();
    const output = await runAgent({ name: "Mail", model: model.id, tools: createMicrosoft365Tools({ accessToken: TOKEN, fetch }) }, "Draft a hello.", { providers: [model], autoTracing: false });
    expect(output.toolResults[0]).toMatchObject({ name: "outlook_create_draft", ok: false });
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool with the high risk, and calls Graph only once approved", async () => {
    const { createMicrosoft365Tools } = await load();
    const { fetch, calls } = fakeFetch(() => json({ id: "D1", conversationId: "c1" }, 201));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = draftModel();
    const denied = await runAgent({ name: "Mail", model: model.id, tools: createMicrosoft365Tools({ accessToken: TOKEN, fetch }) }, "Draft a hello.", { providers: [model], autoTracing: false, approveTool: refused });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "outlook_create_draft", risk: "high" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(calls).toHaveLength(0);
    model = draftModel();
    const approved = await runAgent({ name: "Mail", model: model.id, tools: createMicrosoft365Tools({ accessToken: TOKEN, fetch }) }, "Draft a hello.", { providers: [model], autoTracing: false, approveTool: () => ({ approved: true }) });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { draftId: "D1" } });
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });

  it("refuses an approved-less send and a Teams post the same way, and runs a read with no handler", async () => {
    const { createMicrosoft365Tools } = await load();
    const { fetch, calls } = fakeFetch(() => json({ value: [] }));
    const tools = createMicrosoft365Tools({ accessToken: TOKEN, fetch, allowSend: true });
    for (const [name, args] of [["outlook_send_draft", { draftId: "D1" }], ["teams_post_channel_message", { teamId: "t", channelId: "c", content: "x" }], ["calendar_create_event", { subject: "s", start: "2026-03-02T15:00:00", end: "2026-03-02T16:00:00" }]] as const) {
      const model = scriptedModel({ id: `m365-${name}`, turns: [{ toolCalls: [{ id: "call-1", name, arguments: args }] }, "Done."] });
      const output = await runAgent({ name: "Agent", model: model.id, tools }, "Go.", { providers: [model], autoTracing: false });
      expect(output.toolResults[0], name).toMatchObject({ name, ok: false });
    }
    expect(calls).toHaveLength(0);
    const model = scriptedModel({ id: "m365-read", turns: [{ toolCalls: [{ id: "call-1", name: "outlook_search_messages", arguments: { query: "a" } }] }, "Read."] });
    const output = await runAgent({ name: "Agent", model: model.id, tools }, "Search.", { providers: [model], autoTracing: false });
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { messages: [] } });
    expect(calls).toHaveLength(1);
  });
});

describe("createMicrosoft365Tools: switches take booleans only", () => {
  it("refuses a non-boolean allowSend such as \"false\" or \"off\", so a string cannot leave sending on", async () => {
    const { createMicrosoft365Tools } = await load();
    for (const value of ["false", "off", "FALSE", " 0", 0, null]) {
      expect(() => createMicrosoft365Tools({ accessToken: TOKEN, allowSend: value as never }), String(value)).toThrow(TypeError);
    }
  });
});
