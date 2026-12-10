import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime } from "../runtime.js";
import { ProviderRegistry } from "../models.js";
import { ToolRegistry } from "../tools.js";
import { InMemoryTraceSink } from "../tracing.js";
import type { AgentSpec, JsonObject, JsonValue, ToolApprovalRequest, ToolDefinition, ToolExecutionContext } from "../types.js";

// Loaded by name so that, before the connector exists, every test fails by its own name.
const connector: Record<string, unknown> = await import("./youtube.js").catch(() => ({}));
function createYouTubeTools(options: Record<string, unknown>): ToolDefinition[] {
  const factory = connector.createYouTubeTools;
  if (typeof factory !== "function") throw new Error("createYouTubeTools is not exported from ./youtube.js");
  return (factory as (options: Record<string, unknown>) => ToolDefinition[])(options);
}

const TOKEN = "fixture-youtube-token";
const KEY = "fixture-youtube-key";
const API = "https://www.googleapis.com/youtube/v3";
const VIDEO = "abcdefghijk";
const CHANNEL = "UCabcdefghijklmnopqrstuv";
const PLAYLIST = "PLfixtureplaylist01";
const READ_TOOLS = ["youtube_search", "youtube_get_videos", "youtube_get_channel", "youtube_list_playlist_items", "youtube_list_comment_threads", "youtube_list_captions"];
const WRITE_TOOLS = ["youtube_reply_to_comment", "youtube_add_to_playlist"];
const DELETE_TOOLS = ["youtube_delete_comment"];

interface Recorded { readonly url: string; readonly method: string; readonly headers: Record<string, string>; readonly body: unknown }
type Reply = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> };

function fakeFetch(reply: (call: Recorded, index: number) => Reply | Promise<Reply>) {
  const calls: Recorded[] = [];
  const fetch = vi.fn(async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {}) => {
    const call: Recorded = { url, method: init.method ?? "GET", headers: { ...(init.headers ?? {}) }, body: init.body === undefined ? undefined : JSON.parse(init.body) };
    calls.push(call);
    const answer = await reply(call, calls.length - 1);
    return new Response(answer.status === 204 ? null : answer.text ?? JSON.stringify(answer.json ?? {}), { status: answer.status ?? 200, headers: { "content-type": "application/json", ...(answer.headers ?? {}) } });
  });
  return { fetch, calls };
}
function tools(options: Record<string, unknown> = {}, reply: (call: Recorded, index: number) => Reply | Promise<Reply> = () => ({ json: { items: [] } })) {
  const fake = fakeFetch(reply);
  const list = createYouTubeTools({ token: TOKEN, fetch: fake.fetch, ...options });
  const byName = (name: string) => {
    const tool = list.find((item) => item.name === name);
    if (tool === undefined) throw new Error(`no tool ${name}`);
    return tool;
  };
  const call = async (name: string, input: JsonObject, context: Partial<ToolExecutionContext> = {}) => await byName(name).execute(input, context as ToolExecutionContext) as JsonValue;
  return { list, byName, call, ...fake };
}
async function failure(work: Promise<unknown>) {
  const error = await work.then(() => undefined, (e: unknown) => e);
  expect(error, "expected a rejection").toBeInstanceOf(Error);
  const record = error as Error & { code?: string; status?: number; reason?: string };
  expect(record.name).toBe("YouTubeToolError");
  return record;
}
const video = (id: string) => ({ id, snippet: { title: `Video ${id}`, channelId: CHANNEL, channelTitle: "Fixture channel", publishedAt: "2026-01-01T00:00:00Z", description: "A fixture video." }, statistics: { viewCount: "10", likeCount: "2", commentCount: "1" }, contentDetails: { duration: "PT1M" } });
const hit = (id: string) => ({ id: { kind: "youtube#video", videoId: id }, snippet: { title: `Hit ${id}`, channelId: CHANNEL, channelTitle: "Fixture channel", publishedAt: "2026-01-01T00:00:00Z" } });

describe("createYouTubeTools", () => {
  it("returns read, write and delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    expect(tools().list.map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
    expect(tools({ allowDelete: false }).list.map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    expect(tools({ readOnly: true }).list.map((tool) => tool.name)).toEqual(READ_TOOLS);
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", () => {
    expect(() => createYouTubeTools({})).toThrow(/exactly one of/);
    expect(() => createYouTubeTools({ token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one of/);
    expect(() => createYouTubeTools({ token: TOKEN, apiKey: KEY })).toThrow(/exactly one of/);
    expect(() => createYouTubeTools({ token: "" })).toThrow(/token/);
    expect(() => createYouTubeTools({ getToken: "no" })).toThrow(/getToken/);
    expect(() => createYouTubeTools({ token: 5 })).toThrow(TypeError);
    for (const options of [{ token: TOKEN, getToken: () => TOKEN }, { token: TOKEN, timeoutMs: -1 }, { token: TOKEN, maxResults: 51 }]) {
      try { createYouTubeTools(options); } catch (error) { expect(String(error)).not.toContain(TOKEN); }
    }
    expect(() => createYouTubeTools({ token: TOKEN, baseUrl: "http://example.test" })).toThrow(/https/);
    expect(() => createYouTubeTools({ token: TOKEN, baseUrl: "https://example.test/path?x=1" })).toThrow();
    expect(() => createYouTubeTools({ token: TOKEN, baseUrl: "http://127.0.0.1:9" })).not.toThrow();
  });

  it("refuses a readOnly or allowDelete that is not true or false, naming the option without echoing the value", () => {
    for (const option of ["readOnly", "allowDelete"]) {
      for (const value of ["secret-flag-value", 1, null]) {
        let error: unknown;
        try { createYouTubeTools({ token: TOKEN, [option]: value }); } catch (caught) { error = caught; }
        expect(error, `${option}=${String(value)}`).toBeInstanceOf(TypeError);
        expect((error as Error).message).toBe(`createYouTubeTools: ${option} must be true or false.`);
        expect((error as Error).message).not.toContain("secret-flag-value");
      }
    }
    expect(tools({ readOnly: undefined, allowDelete: undefined }).list.map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
    expect(tools({ readOnly: false, allowDelete: true }).list.map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
  });

  it("tells the model that youtube_list_captions needs an OAuth token", () => {
    expect(tools().byName("youtube_list_captions").description).toContain("OAuth token");
  });

  it("sends the token only in the documented header to the YouTube API", async () => {
    const { call, calls } = tools({}, () => ({ json: { items: [video(VIDEO)] } }));
    await call("youtube_get_videos", { ids: [VIDEO] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.startsWith(`${API}/videos?`)).toBe(true);
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]!.url).not.toContain(TOKEN);
    expect(JSON.stringify(calls[0]!.body ?? "")).not.toContain(TOKEN);
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { byName } = tools();
    for (const name of READ_TOOLS) {
      const annotations = byName(name).annotations!;
      expect(annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(annotations.destructive).not.toBe(true);
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = byName(name).annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(["high", "critical"]).toContain(annotations.risk);
      expect(annotations.readOnly).not.toBe(true);
      expect(annotations.approval?.mode).not.toBe("never");
      expect(annotations.dataClasses?.length).toBeGreaterThan(0);
    }
    expect(byName("youtube_delete_comment").annotations!.risk).toBe("critical");
  });

  it("follows the vendor cursor up to maxPages and maxResults and marks truncated", async () => {
    const { call, calls } = tools({ maxPages: 2, maxResults: 3 }, (request) => request.url.includes("pageToken=p2")
      ? { json: { items: [hit("bbbbbbbbbb2"), hit("bbbbbbbbbb3")], nextPageToken: "p3" } }
      : { json: { items: [hit("bbbbbbbbbb0"), hit("bbbbbbbbbb1")], nextPageToken: "p2" } });
    const answer = await call("youtube_search", { q: "fixture topic", type: "video", order: "relevance" }) as { results: { id: string }[]; truncated: boolean; nextPageToken?: string };
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toContain("q=fixture+topic");
    expect(calls[0]!.url).toContain("type=video");
    expect(calls[1]!.url).toContain("pageToken=p2");
    expect(answer.results.map((item) => item.id)).toEqual(["bbbbbbbbbb0", "bbbbbbbbbb1", "bbbbbbbbbb2"]);
    expect(answer.truncated).toBe(true);
    const done = tools({}, () => ({ json: { items: [hit("bbbbbbbbbb0")] } }));
    expect(((await done.call("youtube_search", { q: "x" })) as { truncated: boolean }).truncated).toBe(false);
    expect(done.calls).toHaveLength(1);
  });

  it("refuses an id or name that could change the request path, without calling the API", async () => {
    const { call, calls } = tools({}, () => ({ json: { items: [] } }));
    for (const id of ["", "short", "abcdefghij/", "abcdefghijkl", "abc def ghi", "../abcdefgh", "abcdefghi?x"]) {
      expect((await failure(call("youtube_list_comment_threads", { videoId: id }))).code, id).toBe("invalid_input");
      expect((await failure(call("youtube_list_captions", { videoId: id }))).code, id).toBe("invalid_input");
      expect((await failure(call("youtube_get_videos", { ids: [id] }))).code, id).toBe("invalid_input");
    }
    for (const id of ["", "UCshort", "XC" + "a".repeat(22), "UC" + "a".repeat(23), "UC/../" + "a".repeat(16)]) expect((await failure(call("youtube_get_channel", { id }))).code, id).toBe("invalid_input");
    for (const handle of ["", "@ab", "noat", "@" + "a".repeat(31), "@a/b/c", "@bad name"]) expect((await failure(call("youtube_get_channel", { handle }))).code, handle).toBe("invalid_input");
    expect((await failure(call("youtube_get_channel", {}))).code).toBe("invalid_input");
    expect((await failure(call("youtube_get_channel", { id: CHANNEL, handle: "@fixture" }))).code).toBe("invalid_input");
    for (const id of ["", "a", "a".repeat(65), "PL/../x", "PL x"]) expect((await failure(call("youtube_list_playlist_items", { playlistId: id }))).code, id).toBe("invalid_input");
    expect((await failure(call("youtube_get_videos", { ids: [] }))).code).toBe("invalid_input");
    expect((await failure(call("youtube_get_videos", { ids: Array.from({ length: 51 }, () => VIDEO) }))).code).toBe("invalid_input");
    expect((await failure(call("youtube_search", { q: "" }))).code).toBe("invalid_input");
    expect((await failure(call("youtube_search", { q: "x".repeat(501) }))).code).toBe("invalid_input");
    expect((await failure(call("youtube_search", { q: "x", type: "live" as never }))).code).toBe("invalid_input");
    expect((await failure(call("youtube_reply_to_comment", { parentId: "a/b", text: "hi" }))).code).toBe("invalid_input");
    expect((await failure(call("youtube_reply_to_comment", { parentId: "Ugfixture01", text: "" }))).code).toBe("invalid_input");
    expect((await failure(call("youtube_reply_to_comment", { parentId: "Ugfixture01", text: "x".repeat(10_001) }))).code).toBe("invalid_input");
    expect((await failure(call("youtube_add_to_playlist", { playlistId: "PL/..", videoId: VIDEO }))).code).toBe("invalid_input");
    expect((await failure(call("youtube_delete_comment", { commentId: "../x" }))).code).toBe("invalid_input");
    expect(calls).toHaveLength(0);
    const ok = tools({}, () => ({ json: { items: [] } }));
    await ok.call("youtube_get_channel", { handle: "@fixture_channel" });
    expect(ok.calls[0]!.url).toContain("forHandle=%40fixture_channel");
  });

  it("errors carry status and code only, never the message, body or token", async () => {
    const secret = "never-print-this-sentence";
    for (const [status, code] of [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [409, "conflict"], [429, "rate_limited"], [400, "http_error"], [500, "http_error"]] as const) {
      const { call } = tools({}, () => ({ status, json: { error: { code: status, message: `${secret} ${TOKEN}`, errors: [{ reason: "quotaExceeded", message: secret }] } } }));
      const error = await failure(call("youtube_get_videos", { ids: [VIDEO] }));
      expect(error).toMatchObject({ code, status });
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toMatch(new RegExp(`${secret}|${TOKEN}|googleapis`));
    }
    const reason = tools({}, () => ({ status: 403, json: { error: { errors: [{ reason: "quotaExceeded" }] } } }));
    expect((await failure(reason.call("youtube_get_videos", { ids: [VIDEO] }))).reason).toBe("quotaExceeded");
    const odd = tools({}, () => ({ status: 403, json: { error: { errors: [{ reason: `${secret} with spaces` }] } } }));
    expect((await failure(odd.call("youtube_get_videos", { ids: [VIDEO] }))).reason).toBeUndefined();
    const network = tools({}, () => { throw new Error(`${secret} ${TOKEN}`); });
    const failed = await failure(network.call("youtube_get_videos", { ids: [VIDEO] }));
    expect(failed.code).toBe("http_error");
    expect(failed.message).not.toContain(secret);
    const garbled = tools({}, () => ({ text: `<html>${secret}</html>` }));
    const invalid = await failure(garbled.call("youtube_get_videos", { ids: [VIDEO] }));
    expect(invalid.code).toBe("invalid_response");
    expect(invalid.message).not.toContain(secret);
    const none = tools({ token: undefined, getToken: () => { throw new Error(`${secret} ${TOKEN}`); } });
    const missing = await failure(none.call("youtube_get_videos", { ids: [VIDEO] }));
    expect(missing.code).toBe("credential_unavailable");
    expect(missing.message).not.toContain(secret);
    expect(none.calls).toHaveLength(0);
    const slow = tools({ timeoutMs: 20 }, () => new Promise<Reply>(() => undefined));
    expect((await failure(slow.call("youtube_get_videos", { ids: [VIDEO] }))).code).toBe("timeout");
  });

  it("retries a 429 once with a capped Retry-After for reads and never retries a write on 5xx", async () => {
    const reads = tools({}, (_call, index) => index === 0 ? { status: 429, headers: { "retry-after": "0" }, json: {} } : { json: { items: [video(VIDEO)] } });
    const answer = await reads.call("youtube_get_videos", { ids: [VIDEO] }) as { videos: unknown[] };
    expect(reads.calls).toHaveLength(2);
    expect(answer.videos).toHaveLength(1);
    const twice = tools({}, () => ({ status: 429, headers: { "retry-after": "0" }, json: {} }));
    expect((await failure(twice.call("youtube_get_videos", { ids: [VIDEO] }))).code).toBe("rate_limited");
    expect(twice.calls).toHaveLength(2);
    const write = tools({}, () => ({ status: 503, json: {} }));
    expect((await failure(write.call("youtube_reply_to_comment", { parentId: "Ugfixture01", text: "hi" }))).code).toBe("http_error");
    expect(write.calls).toHaveLength(1);
    const limited = tools({}, () => ({ status: 429, headers: { "retry-after": "0" }, json: {} }));
    expect((await failure(limited.call("youtube_reply_to_comment", { parentId: "Ugfixture01", text: "hi" }))).code).toBe("rate_limited");
    expect(limited.calls).toHaveLength(1);
  });

  it("asks getToken for the token on every call", async () => {
    let n = 0;
    const getToken = vi.fn(async () => `fixture-token-${++n}`);
    const { call, calls } = tools({ token: undefined, getToken }, () => ({ json: { items: [] } }));
    await call("youtube_get_videos", { ids: [VIDEO] });
    await call("youtube_get_videos", { ids: [VIDEO] });
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(calls.map((c) => c.headers.authorization)).toEqual(["Bearer fixture-token-1", "Bearer fixture-token-2"]);
  });

  it("an API key goes only in the x-goog-api-key header and never in the URL", async () => {
    const { call, calls } = tools({ token: undefined, apiKey: KEY }, () => ({ json: { items: [video(VIDEO)] } }));
    await call("youtube_get_videos", { ids: [VIDEO] });
    expect(calls[0]!.headers["x-goog-api-key"]).toBe(KEY);
    expect(calls[0]!.headers.authorization).toBeUndefined();
    expect(calls[0]!.url).not.toContain(KEY);
    expect(calls[0]!.url).not.toMatch(/[?&]key=/);
  });

  it("write tools are omitted in API-key mode", () => {
    const { list } = tools({ token: undefined, apiKey: KEY });
    expect(list.map((tool) => tool.name)).toEqual(READ_TOOLS);
  });

  it("writes send the documented JSON bodies", async () => {
    const reply = tools({}, (request) => request.method === "DELETE" ? { status: 204 } : { json: { id: "Ugnew0001", snippet: { textDisplay: "hi" } } });
    await reply.call("youtube_reply_to_comment", { parentId: "Ugfixture01", text: "Thanks for watching" });
    expect(reply.calls[0]).toMatchObject({ method: "POST", url: `${API}/comments?part=snippet` });
    expect(reply.calls[0]!.body).toEqual({ snippet: { parentId: "Ugfixture01", textOriginal: "Thanks for watching" } });
    await reply.call("youtube_add_to_playlist", { playlistId: PLAYLIST, videoId: VIDEO });
    expect(reply.calls[1]).toMatchObject({ method: "POST", url: `${API}/playlistItems?part=snippet` });
    expect(reply.calls[1]!.body).toEqual({ snippet: { playlistId: PLAYLIST, resourceId: { kind: "youtube#video", videoId: VIDEO } } });
    expect(await reply.call("youtube_delete_comment", { commentId: "Ugfixture01" })).toEqual({ deleted: true, commentId: "Ugfixture01" });
    expect(reply.calls[2]).toMatchObject({ method: "DELETE", url: `${API}/comments?id=Ugfixture01` });
  });
});

describe("edge cases", () => {
  it("ignores options and inputs inherited from Object.prototype", async () => {
    const keys = { token: TOKEN, apiKey: KEY, readOnly: true, allowDelete: false, ids: [VIDEO], q: "inherited", videoId: VIDEO, maxResults: 1 };
    const previous = new Map<string, PropertyDescriptor | undefined>();
    try {
      for (const [key, value] of Object.entries(keys)) {
        previous.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
        Object.defineProperty(Object.prototype, key, { value, writable: true, configurable: true });
      }
      const fake = fakeFetch(() => ({ json: { items: [] } }));
      expect(() => createYouTubeTools({ fetch: fake.fetch })).toThrow(/exactly one of/);
      const own = createYouTubeTools({ token: "own-token-value", fetch: fake.fetch });
      expect(own.map((tool) => tool.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS]);
      const get = own.find((tool) => tool.name === "youtube_get_videos")!;
      const error = await get.execute({}, {} as ToolExecutionContext).then(() => undefined, (e: unknown) => e) as Error & { code?: string };
      expect(error.code).toBe("invalid_input");
      const search = own.find((tool) => tool.name === "youtube_search")!;
      expect(await search.execute({}, {} as ToolExecutionContext).then(() => "ran", () => "refused")).toBe("refused");
      expect(fake.calls).toHaveLength(0);
      await get.execute({ ids: [VIDEO] }, {} as ToolExecutionContext);
      expect(fake.calls[0]!.headers.authorization).toBe("Bearer own-token-value");
    } finally {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
        else Reflect.deleteProperty(Object.prototype, key);
      }
    }
  });

  it("an aborted signal stops before the request", async () => {
    const { call, calls } = tools({}, () => ({ json: { items: [] } }));
    const controller = new AbortController(); controller.abort();
    const error = await failure(call("youtube_get_videos", { ids: [VIDEO] }, { signal: controller.signal }));
    expect(error.code).toBe("aborted");
    expect(calls).toHaveLength(0);
  });
});

describe("approval through the runtime", () => {
  const agent: AgentSpec = { id: "youtube-agent", name: "YouTube agent", model: "scripted", instructions: "Use YouTube.", tools: ["youtube_get_videos", "youtube_reply_to_comment"], sandbox: { mode: "none" } };
  function runtimeFor(call: { name: string; arguments: JsonObject }, approveTool?: (request: ToolApprovalRequest) => { approved: boolean; reviewerId?: string }) {
    const fake = fakeFetch((request) => request.method === "POST" ? { json: { id: "Ugnew0001", snippet: { textDisplay: "hi" } } } : { json: { items: [video(VIDEO)] } });
    const registry = new ToolRegistry();
    for (const tool of createYouTubeTools({ token: TOKEN, fetch: fake.fetch })) registry.register(tool);
    let turns = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({ id: "scripted", supports: ["text"], async generate() { return ++turns === 1 ? { content: "", toolCalls: [{ id: "call-1", ...call }] } : { content: "Done." }; } }),
      tools: registry, trace: new InMemoryTraceSink(), maxTurns: 3, ...(approveTool === undefined ? {} : { approveTool })
    });
    return { ...fake, run: () => runtime.run(agent, { input: "Reply." }) };
  }
  const reply = { name: "youtube_reply_to_comment", arguments: { parentId: "Ugfixture01", text: "Thanks" } };

  it("refuses a write when no approveTool handler is configured, and YouTube is never called", async () => {
    const fixture = runtimeFor(reply);
    const output = await fixture.run();
    expect(output.toolResults[0]).toMatchObject({ name: "youtube_reply_to_comment", ok: false, content: { approval: "rejected" } });
    expect(fixture.calls).toHaveLength(0);
  });

  it("runs a write once approveTool approves it, and a read without asking", async () => {
    const approveTool = vi.fn((_request: ToolApprovalRequest) => ({ approved: true, reviewerId: "reviewer-1" }));
    const written = await runtimeFor(reply, approveTool).run();
    expect(approveTool).toHaveBeenCalledTimes(1);
    expect(approveTool.mock.calls[0]![0]).toMatchObject({ toolName: "youtube_reply_to_comment", risk: "high" });
    expect(written.toolResults[0]).toMatchObject({ ok: true });
    const reader = vi.fn((_request: ToolApprovalRequest) => ({ approved: false }));
    const read = await runtimeFor({ name: "youtube_get_videos", arguments: { ids: [VIDEO] } }, reader).run();
    expect(reader).not.toHaveBeenCalled();
    expect(read.toolResults[0]).toMatchObject({ ok: true });
  });
});
