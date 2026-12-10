import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime } from "../runtime.js";
import { ProviderRegistry } from "../models.js";
import { ToolRegistry } from "../tools.js";
import type { AgentSpec, JsonObject, JsonValue, ToolDefinition, ToolExecutionContext } from "../types.js";
import type { SlackFetch, SlackToolsOptions } from "./slack.js";

// Loaded at run time so that, before the connector exists, every test below fails by name instead of the file failing to load.
const slack = await import("./slack.js").catch(() => ({})) as Partial<typeof import("./slack.js")>;
const { createSlackTools, SLACK_API_BASE_URL, SLACK_PAGE_LIMIT_MAX, SLACK_SEARCH_COUNT_MAX, SlackApiError } =
  slack as typeof import("./slack.js");

const TOKEN = "xoxb-fixture-slack-token-0123456789";

interface Call { url: string; method: string; headers: Record<string, string>; body: unknown }

/** A fake Slack Web API: records each request and answers with the next queued reply (default `{ ok: true }`). */
function fakeSlack(...replies: ({ status?: number; body?: unknown; raw?: string } | Error)[]) {
  const calls: Call[] = [];
  const fetch = vi.fn<SlackFetch>(async (url, init) => {
    calls.push({ url, method: init.method, headers: { ...init.headers }, body: init.body === undefined ? undefined : JSON.parse(init.body) as unknown });
    const reply = replies.shift() ?? { body: { ok: true } };
    if (reply instanceof Error) throw reply;
    return {
      status: reply.status ?? 200,
      json: async () => reply.raw !== undefined ? JSON.parse(reply.raw) as unknown : reply.body
    };
  });
  return { fetch, calls };
}

function toolsWith(fetch: SlackFetch, options: Partial<SlackToolsOptions> = {}): Map<string, ToolDefinition> {
  return new Map(createSlackTools({ token: TOKEN, fetch, ...options }).map((tool) => [tool.name, tool]));
}

const context = (extra: Partial<ToolExecutionContext> = {}) => ({ ...extra }) as ToolExecutionContext;

async function call(tools: Map<string, ToolDefinition>, name: string, input: JsonObject, extra: Partial<ToolExecutionContext> = {}): Promise<JsonValue> {
  const tool = tools.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return tool.execute(input, context(extra));
}

const READ_TOOLS = ["slack_list_channels", "slack_channel_history", "slack_thread_replies", "slack_user_info", "slack_search_messages"];
const WRITE_TOOLS = ["slack_post_message", "slack_reply_in_thread", "slack_add_reaction"];

describe("createSlackTools", () => {
  it("returns the read and write tools of the Slack Web API", () => {
    const { fetch } = fakeSlack();
    expect([...toolsWith(fetch).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect(SLACK_API_BASE_URL).toBe("https://slack.com/api");
    expect(SLACK_PAGE_LIMIT_MAX).toBe(200);
    expect(SLACK_SEARCH_COUNT_MAX).toBe(100);
  });

  it("marks read tools read-only, open-world and low risk", () => {
    const tools = toolsWith(fakeSlack().fetch);
    for (const name of READ_TOOLS) {
      const annotations = tools.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ readOnly: true, openWorld: true, risk: "low" });
      expect(annotations.destructive, name).not.toBe(true);
      expect(annotations.auth?.[0], name).toMatchObject({ type: "oauth2" });
      expect(tools.get(name)!.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    }
  });

  it("marks every write tool destructive, open-world and high risk, never approval mode never", () => {
    const tools = toolsWith(fakeSlack().fetch);
    for (const name of WRITE_TOOLS) {
      const annotations = tools.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true, risk: "high" });
      expect(annotations.readOnly, name).not.toBe(true);
      expect(annotations.approval?.mode, name).not.toBe("never");
      expect(annotations.auth?.[0]?.scopes?.length, name).toBeGreaterThan(0);
    }
  });

  it("refuses options without exactly one credential source", () => {
    const { fetch } = fakeSlack();
    const refusal = /Slack tools need exactly one of token or getToken/;
    expect(() => createSlackTools({ fetch })).toThrow(refusal);
    expect(() => createSlackTools({ fetch, token: "" })).toThrow(refusal);
    expect(() => createSlackTools({ fetch, token: TOKEN, getToken: () => TOKEN })).toThrow(refusal);
  });

  it("refuses an empty token beside getToken, and a timeout Node cannot schedule", () => {
    const { fetch } = fakeSlack();
    expect(() => createSlackTools({ fetch, token: "", getToken: () => TOKEN })).toThrow(/Slack tools need exactly one of token or getToken/);
    for (const timeoutMs of [1500.5, 5e9, 0, Number.NaN]) {
      expect(() => createSlackTools({ fetch, token: TOKEN, timeoutMs }), String(timeoutMs)).toThrow(/timeoutMs must be a whole number/);
    }
  });

  it("never reads a credential inherited from the options prototype", () => {
    const options = Object.create({ token: TOKEN }) as SlackToolsOptions;
    expect(() => createSlackTools(options)).toThrow(/Slack tools need exactly one of token or getToken/);
  });
});

describe("Slack read tools", () => {
  it("lists channels with a capped page and projects compact rows", async () => {
    const { fetch, calls } = fakeSlack({ body: {
      ok: true,
      channels: [{ id: "C1", name: "general", is_private: false, is_archived: false, is_member: true, num_members: 12,
        topic: { value: "Company news" }, purpose: { value: "Everyone" }, created: 1, creator: "U9", shared_team_ids: ["T1"] }],
      response_metadata: { next_cursor: "dGVhbTpDMDYx" }
    } });
    const result = await call(toolsWith(fetch), "slack_list_channels", { limit: 2, cursor: "abc", types: ["public_channel", "private_channel"] });
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(`${url.origin}${url.pathname}`).toBe("https://slack.com/api/conversations.list");
    expect(Object.fromEntries(url.searchParams)).toEqual({ limit: "2", cursor: "abc", types: "public_channel,private_channel", exclude_archived: "true" });
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.headers).toEqual({ authorization: `Bearer ${TOKEN}` });
    expect(result).toEqual({
      channels: [{ id: "C1", name: "general", isPrivate: false, isArchived: false, isMember: true, memberCount: 12, topic: "Company news", purpose: "Everyone" }],
      nextCursor: "dGVhbTpDMDYx"
    });
  });

  it("defaults list paging to 100 public channels and reports no next cursor", async () => {
    const { fetch, calls } = fakeSlack({ body: { ok: true, channels: [], response_metadata: { next_cursor: "" } } });
    const result = await call(toolsWith(fetch), "slack_list_channels", {});
    expect(Object.fromEntries(new URL(calls[0]!.url).searchParams)).toEqual({ limit: "100", types: "public_channel", exclude_archived: "true" });
    expect(result).toEqual({ channels: [], nextCursor: null });
  });

  it("reads channel history with cursor and time bounds, truncating long text", async () => {
    const long = "x".repeat(5000);
    const { fetch, calls } = fakeSlack({ body: {
      ok: true, has_more: true, response_metadata: { next_cursor: "next" },
      messages: [
        { type: "message", ts: "1700000000.000100", user: "U1", text: "hello", thread_ts: "1700000000.000100", reply_count: 2,
          reactions: [{ name: "wave", count: 3, users: ["U2"] }], blocks: [{ type: "rich_text" }] },
        { type: "message", ts: "1700000001.000200", bot_id: "B1", text: long }
      ]
    } });
    const result = await call(toolsWith(fetch), "slack_channel_history",
      { channel: "C1", limit: 50, cursor: "c", oldest: "1699999999.000000", latest: "1700000002.000000" });
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/api/conversations.history");
    expect(Object.fromEntries(url.searchParams)).toEqual({ channel: "C1", limit: "50", cursor: "c", oldest: "1699999999.000000", latest: "1700000002.000000" });
    expect(result).toEqual({
      messages: [
        { ts: "1700000000.000100", user: "U1", text: "hello", threadTs: "1700000000.000100", replyCount: 2, reactions: [{ name: "wave", count: 3 }] },
        { ts: "1700000001.000200", user: null, botId: "B1", text: "x".repeat(4000), truncated: true, threadTs: null, replyCount: 0, reactions: [] }
      ],
      hasMore: true,
      nextCursor: "next"
    });
  });

  it("reads thread replies", async () => {
    const { fetch, calls } = fakeSlack({ body: { ok: true, has_more: false, messages: [{ ts: "1.2", user: "U1", text: "root", thread_ts: "1.2", reply_count: 1 }] } });
    const result = await call(toolsWith(fetch), "slack_thread_replies", { channel: "C1", ts: "1.2" });
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/api/conversations.replies");
    expect(Object.fromEntries(url.searchParams)).toEqual({ channel: "C1", ts: "1.2", limit: "50" });
    expect(result).toEqual({ messages: [{ ts: "1.2", user: "U1", text: "root", threadTs: "1.2", replyCount: 1, reactions: [] }], hasMore: false, nextCursor: null });
  });

  it("reads user info without contact details", async () => {
    const { fetch, calls } = fakeSlack({ body: { ok: true, user: {
      id: "U1", name: "ada", real_name: "Ada Lovelace", deleted: false, is_bot: false, tz: "Europe/London",
      profile: { display_name: "ada", email: "ada@example.com", phone: "123" }
    } } });
    const result = await call(toolsWith(fetch), "slack_user_info", { user: "U1" });
    expect(new URL(calls[0]!.url).pathname).toBe("/api/users.info");
    expect(new URL(calls[0]!.url).searchParams.get("user")).toBe("U1");
    expect(result).toEqual({ id: "U1", name: "ada", realName: "Ada Lovelace", displayName: "ada", isBot: false, deleted: false, timezone: "Europe/London" });
    expect(JSON.stringify(result)).not.toContain("example.com");
  });

  it("searches messages with a capped count", async () => {
    const { fetch, calls } = fakeSlack({ body: { ok: true, messages: {
      total: 31, paging: { page: 2, pages: 4 },
      matches: [{ ts: "5.6", user: "U1", text: "deploy done", permalink: "https://example.com/archives/C1/p56", channel: { id: "C1", name: "ops" } }]
    } } });
    const result = await call(toolsWith(fetch), "slack_search_messages", { query: "deploy in:#ops", count: 10, page: 2 });
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/api/search.messages");
    expect(Object.fromEntries(url.searchParams)).toEqual({ query: "deploy in:#ops", count: "10", page: "2" });
    expect(result).toEqual({ total: 31, page: 2, pageCount: 4,
      matches: [{ ts: "5.6", channelId: "C1", channelName: "ops", user: "U1", text: "deploy done", permalink: "https://example.com/archives/C1/p56" }] });
  });

  it.each([
    ["slack_list_channels", { limit: 201 }],
    ["slack_list_channels", { limit: 0 }],
    ["slack_list_channels", { types: ["everything"] }],
    ["slack_channel_history", { channel: "" }],
    ["slack_channel_history", { channel: "C1", limit: 1.5 }],
    ["slack_thread_replies", { channel: "C1" }],
    ["slack_search_messages", { query: "x", count: 101 }],
    ["slack_user_info", {}],
    ["slack_post_message", { channel: "C1", text: "" }],
    ["slack_add_reaction", { channel: "C1", ts: "1.2", name: "" }]
  ] as const)("refuses %s input %j before any request", async (name, input) => {
    const { fetch } = fakeSlack();
    await expect(call(toolsWith(fetch), name, input as unknown as JsonObject)).rejects.toThrow(TypeError);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("Slack write tools", () => {
  it("posts a message as JSON", async () => {
    const { fetch, calls } = fakeSlack({ body: { ok: true, channel: "C1", ts: "9.9", message: { text: "hi", user: "U0" } } });
    const result = await call(toolsWith(fetch), "slack_post_message", { channel: "C1", text: "hi" });
    expect(calls[0]).toEqual({ url: "https://slack.com/api/chat.postMessage", method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json; charset=utf-8" }, body: { channel: "C1", text: "hi" } });
    expect(result).toEqual({ channel: "C1", ts: "9.9" });
  });

  it("replies in a thread, optionally broadcasting to the channel", async () => {
    const { fetch, calls } = fakeSlack({ body: { ok: true, channel: "C1", ts: "9.10" } });
    const result = await call(toolsWith(fetch), "slack_reply_in_thread", { channel: "C1", threadTs: "9.9", text: "on it", broadcast: true });
    expect(calls[0]!.url).toBe("https://slack.com/api/chat.postMessage");
    expect(calls[0]!.body).toEqual({ channel: "C1", text: "on it", thread_ts: "9.9", reply_broadcast: true });
    expect(result).toEqual({ channel: "C1", ts: "9.10", threadTs: "9.9" });
  });

  it("adds a reaction by emoji name, without surrounding colons", async () => {
    const { fetch, calls } = fakeSlack({ body: { ok: true } });
    const result = await call(toolsWith(fetch), "slack_add_reaction", { channel: "C1", ts: "9.9", name: ":white_check_mark:" });
    expect(calls[0]!.url).toBe("https://slack.com/api/reactions.add");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.body).toEqual({ channel: "C1", timestamp: "9.9", name: "white_check_mark" });
    expect(result).toEqual({ channel: "C1", ts: "9.9", name: "white_check_mark", added: true });
  });
});

describe("Slack credentials and errors", () => {
  it("asks getToken for the token on every call and sends it only in the auth header", async () => {
    const { fetch, calls } = fakeSlack({ body: { ok: true, channels: [] } }, { body: { ok: true, channel: "C1", ts: "1" } });
    const getToken = vi.fn(async () => TOKEN);
    const tools = new Map(createSlackTools({ getToken, fetch }).map((tool) => [tool.name, tool]));
    await call(tools, "slack_list_channels", {});
    await call(tools, "slack_post_message", { channel: "C1", text: "hi" });
    expect(getToken).toHaveBeenCalledTimes(2);
    for (const request of calls) {
      expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(request.url).not.toContain(TOKEN);
      expect(JSON.stringify(request.body ?? null)).not.toContain(TOKEN);
    }
  });

  it("refuses an empty token from getToken before any request", async () => {
    const { fetch } = fakeSlack();
    const tools = new Map(createSlackTools({ getToken: () => "", fetch }).map((tool) => [tool.name, tool]));
    await expect(call(tools, "slack_list_channels", {})).rejects.toMatchObject({ name: "SlackApiError", code: "missing_token" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("raises a payload-free SlackApiError for a Slack error code", async () => {
    const { fetch } = fakeSlack({ body: { ok: false, error: "channel_not_found", warning: "secret detail", needed: "chat:write" } });
    const error = await call(toolsWith(fetch), "slack_post_message", { channel: "C404", text: "private words" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SlackApiError);
    expect(error).toMatchObject({ status: 200, code: "channel_not_found" });
    const message = (error as Error).message;
    expect(message).toContain("chat.postMessage");
    for (const leak of [TOKEN, "C404", "private words", "secret detail"]) expect(message).not.toContain(leak);
  });

  it("never echoes a token the server reflects in its error code", async () => {
    const { fetch } = fakeSlack({ body: { ok: false, error: `invalid ${TOKEN}` } });
    const error = await call(toolsWith(fetch), "slack_list_channels", {}).catch((e: unknown) => e) as SlackApiError;
    expect(error.code).toBe("unknown_error");
    expect(`${error.message} ${error.code} ${JSON.stringify(error)}`).not.toContain(TOKEN);
  });

  it.each([
    [{ status: 429, body: { ok: false, error: "ratelimited" } }, 429, "ratelimited"],
    [{ status: 500, raw: "<html>oops</html>" }, 500, "http_error"],
    [{ status: 200, raw: "not json" }, 200, "invalid_response"],
    [{ status: 200, body: { channels: [] } }, 200, "invalid_response"]
  ] as const)("maps an HTTP failure %# to its status and code", async (reply, status, code) => {
    const { fetch } = fakeSlack(reply);
    await expect(call(toolsWith(fetch), "slack_list_channels", {})).rejects.toMatchObject({ name: "SlackApiError", status, code });
  });

  it("hides a network error's message, which may carry the request", async () => {
    const { fetch } = fakeSlack(new Error(`connect failed Authorization: Bearer ${TOKEN}`));
    const error = await call(toolsWith(fetch), "slack_list_channels", {}).catch((e: unknown) => e) as SlackApiError;
    expect(error).toMatchObject({ name: "SlackApiError", status: 0, code: "network_error" });
    expect(error.message).not.toContain(TOKEN);
  });

  it("times out a request that does not answer within timeoutMs", async () => {
    const fetch = vi.fn<SlackFetch>((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    }));
    const tools = toolsWith(fetch, { timeoutMs: 20 });
    await expect(call(tools, "slack_list_channels", {})).rejects.toMatchObject({ status: 0, code: "timeout" });
  });

  it("bounds a getToken lookup by timeoutMs and by the run's abort signal", async () => {
    const { fetch } = fakeSlack();
    const hung = () => new Promise<string>(() => {});
    const slow = new Map(createSlackTools({ getToken: hung, fetch, timeoutMs: 20 }).map((tool) => [tool.name, tool]));
    await expect(call(slow, "slack_list_channels", {})).rejects.toMatchObject({ status: 0, code: "timeout" });
    const controller = new AbortController();
    const cancelled = new Map(createSlackTools({ getToken: hung, fetch }).map((tool) => [tool.name, tool]));
    const pending = call(cancelled, "slack_list_channels", {}, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 0, code: "aborted" });
    const getToken = vi.fn(() => TOKEN);
    const already = new Map(createSlackTools({ getToken, fetch }).map((tool) => [tool.name, tool]));
    await expect(call(already, "slack_list_channels", {}, { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "aborted" });
    expect(getToken).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("honours the run's abort signal", async () => {
    const controller = new AbortController();
    const fetch = vi.fn<SlackFetch>((_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    }));
    const pending = call(toolsWith(fetch), "slack_list_channels", {}, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 0, code: "aborted" });
  });
});

describe("Slack tools under the runtime's approval gate", () => {
  const agent: AgentSpec = {
    id: "slack-approval", name: "Slack approval", model: "scripted", instructions: "Use Slack.",
    tools: ["slack_post_message", "slack_list_channels"], sandbox: { mode: "none" }
  };
  function runtimeFor(toolName: string, input: JsonObject, fetch: SlackFetch, approveTool?: () => { approved: boolean }) {
    let turns = 0;
    return new OmegaRuntime({
      providers: new ProviderRegistry().register({
        id: "scripted", supports: ["text"],
        async generate() {
          return ++turns === 1 ? { content: "", toolCalls: [{ id: "call-1", name: toolName, arguments: input }] } : { content: "Done." };
        }
      }),
      tools: createSlackTools({ token: TOKEN, fetch }).reduce((registry, tool) => registry.register(tool), new ToolRegistry()),
      maxTurns: 3,
      ...(approveTool === undefined ? {} : { approveTool })
    });
  }

  it("refuses a write without an approval handler and sends nothing", async () => {
    const { fetch } = fakeSlack();
    const output = await runtimeFor("slack_post_message", { channel: "C1", text: "hi" }, fetch).run(agent, { input: "post" });
    expect(output.toolResults[0]).toMatchObject({ name: "slack_post_message", ok: false,
      error: "Tool approval is required, but no approval handler is configured." });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a write the approval handler declines", async () => {
    const { fetch } = fakeSlack();
    const approveTool = vi.fn(() => ({ approved: false }));
    const output = await runtimeFor("slack_post_message", { channel: "C1", text: "hi" }, fetch, approveTool).run(agent, { input: "post" });
    expect(approveTool).toHaveBeenCalledTimes(1);
    expect(output.toolResults[0]).toMatchObject({ name: "slack_post_message", ok: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends a write once the approval handler approves it", async () => {
    const { fetch, calls } = fakeSlack({ body: { ok: true, channel: "C1", ts: "1.1" } });
    const output = await runtimeFor("slack_post_message", { channel: "C1", text: "hi" }, fetch, () => ({ approved: true })).run(agent, { input: "post" });
    expect(output.toolResults[0]).toMatchObject({ name: "slack_post_message", ok: true, content: { channel: "C1", ts: "1.1" } });
    expect(calls).toHaveLength(1);
  });

  it("runs a read without asking for approval", async () => {
    const { fetch } = fakeSlack({ body: { ok: true, channels: [] } });
    const output = await runtimeFor("slack_list_channels", {}, fetch).run(agent, { input: "list" });
    expect(output.toolResults[0]).toMatchObject({ name: "slack_list_channels", ok: true });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
