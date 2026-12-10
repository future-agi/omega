import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as DiscordModule from "./discord.js";
import type { DiscordFetch, DiscordToolName, DiscordToolsOptions } from "./discord.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let discord: typeof DiscordModule;
beforeEach(async () => {
  discord ??= await import("./discord.js");
});

const TOKEN = "fixture-discord-token";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly redirect: string | undefined;
  readonly signal: AbortSignal;
}

type Reply = { status?: number; json?: unknown; text?: string; link?: string };

function fakeFetch(reply: (request: Recorded) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: DiscordFetch = async (url, init) => {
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
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: (name: string) => (name.toLowerCase() === "link" ? answer.link ?? null : null) },
      text: async () => text
    };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<DiscordToolsOptions> & { fetch: DiscordFetch }): Map<string, ToolDefinition> {
  return new Map(discord.createDiscordTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: DiscordToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: DiscordToolName[] = ["discord_list_channels", "discord_read_messages", "discord_get_message"];
const WRITE_TOOLS: DiscordToolName[] = ["discord_send_message", "discord_add_reaction"];
const DELETE_TOOLS: DiscordToolName[] = ["discord_delete_message"];

function message(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    channel_id: "2002",
    content: `message ${id}`,
    timestamp: "2026-01-01T00:00:00.000000+00:00",
    author: { id: "3003", username: "ada", bot: false, avatar: "avatar-hash", email: "ada@example.com", discriminator: "0" },
    attachments: [{ id: "9", filename: "plan.pdf", size: 1234, content_type: "application/pdf", url: "https://cdn.example/secret-url", proxy_url: "https://cdn.example/proxy" }],
    embeds: [{ title: "noise" }],
    mention_roles: [],
    pinned: false,
    ...extra
  };
}

describe("createDiscordTools", () => {
  it("returns the read tools, the write tools and the delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS, ...DELETE_TOOLS].sort());
    expect([...tools({ fetch, allowDelete: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true, allowDelete: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one credential source, and never echoes the credential", () => {
    expect(() => discord.createDiscordTools({})).toThrow(TypeError);
    expect(() => discord.createDiscordTools({ token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => discord.createDiscordTools({ token: "" })).toThrow(TypeError);
    for (const token of [`${TOKEN} x`, `${TOKEN}\u0000`, `${TOKEN}é`]) {
      try {
        discord.createDiscordTools({ token });
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(token);
      }
    }
    try {
      discord.createDiscordTools({ token: TOKEN, maxResults: 0 });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain(TOKEN);
    }
  });

  it("refuses a boolean option that is not true or false, and a timeoutMs that is not a timer-safe integer", () => {
    const { fetch } = fakeFetch();
    for (const bad of ["false", 0, 1, null, "true"]) {
      expect(() => discord.createDiscordTools({ token: TOKEN, fetch, readOnly: bad as unknown as boolean })).toThrow(TypeError);
      expect(() => discord.createDiscordTools({ token: TOKEN, fetch, allowDelete: bad as unknown as boolean })).toThrow(TypeError);
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Infinity, 2147483648, "5", null]) {
      expect(() => discord.createDiscordTools({ token: TOKEN, fetch, timeoutMs: bad as unknown as number })).toThrow(TypeError);
    }
    expect(() => discord.createDiscordTools({ token: TOKEN, fetch, timeoutMs: 2147483647 })).not.toThrow();
    expect(() => discord.createDiscordTools({ token: TOKEN, fetch, timeoutMs: 1 })).not.toThrow();
    expect(() => discord.createDiscordTools({ token: TOKEN, fetch, maxResults: discord.DISCORD_MAX_RESULTS + 1 })).toThrow(TypeError);
    expect(() => discord.createDiscordTools({ token: TOKEN, fetch, maxPages: 0 })).toThrow(TypeError);
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      expect(map.get(name)!.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(map.get(name)!.annotations?.destructive).toBeUndefined();
    }
    for (const name of [...WRITE_TOOLS, ...DELETE_TOOLS]) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations).toMatchObject({ destructive: true, openWorld: true });
      expect(["high", "critical"]).toContain(annotations.risk);
      expect(annotations.approval?.mode).not.toBe("never");
      expect(annotations.readOnly).toBeUndefined();
    }
    expect(map.get("discord_delete_message")!.annotations?.risk).toBe("critical");
  });

  it("sends the credential only in its header to the pinned API base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    await run(tools({ fetch }), "discord_list_channels", { guildId: "1001" });
    expect(discord.DISCORD_API_BASE).toBe("https://discord.com/api/v10");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.origin).toBe("https://discord.com");
    expect(requests[0]!.url.pathname).toBe("/api/v10/guilds/1001/channels");
    expect(requests[0]!.headers.Authorization).toBe(`Bot ${TOKEN}`);
    expect(requests[0]!.redirect).toBe("manual");
    expect(requests[0]!.url.href).not.toContain(TOKEN);
    expect(JSON.stringify(requests[0]!.body ?? null)).not.toContain(TOKEN);
  });

  it("pages with the API's own cursor up to maxPages and maxResults and marks truncated", async () => {
    // Ids go down the way Discord's newest-first history does; every page is full.
    let next = 100000;
    const page = (count: number) => Array.from({ length: count }, () => message(String(next--)));
    const first = fakeFetch((request) => ({ json: page(Number(request.url.searchParams.get("limit"))) }));
    const result = await run(tools({ fetch: first.fetch, maxResults: 150 }), "discord_read_messages", { channelId: "2002", limit: 150 }) as { messages: JsonObject[]; truncated: boolean };
    expect(first.requests.map((r) => r.url.searchParams.get("limit"))).toEqual(["100", "50"]);
    expect(first.requests[0]!.url.searchParams.get("before")).toBeNull();
    expect(first.requests[1]!.url.searchParams.get("before")).toBe("99901");
    expect(result.messages).toHaveLength(150);
    expect(result.truncated).toBe(true);

    next = 100000;
    const capped = fakeFetch((request) => ({ json: page(Number(request.url.searchParams.get("limit"))) }));
    const byPages = await run(tools({ fetch: capped.fetch, maxResults: 200, maxPages: 2 }), "discord_read_messages", { channelId: "2002", limit: 200 }) as { messages: JsonObject[]; truncated: boolean };
    expect(capped.requests).toHaveLength(2);
    expect(byPages.messages).toHaveLength(200);
    expect(byPages.truncated).toBe(true);

    const short = fakeFetch((request) => ({ json: request.url.searchParams.get("before") === null ? [message("5"), message("4")] : [] }));
    const whole = await run(tools({ fetch: short.fetch }), "discord_read_messages", { channelId: "2002", limit: 10 }) as { messages: JsonObject[]; truncated: boolean };
    expect(short.requests).toHaveLength(1);
    expect(whole.messages).toHaveLength(2);
    expect(whole.truncated).toBe(false);

    const lowered = fakeFetch((request) => ({ json: page(Number(request.url.searchParams.get("limit"))) }));
    const clamped = await run(tools({ fetch: lowered.fetch, maxResults: 30 }), "discord_read_messages", { channelId: "2002", limit: 100 }) as { messages: JsonObject[] };
    expect(clamped.messages).toHaveLength(30);
    expect(lowered.requests[0]!.url.searchParams.get("limit")).toBe("30");
  });

  it("refuses a next page link on another origin", async () => {
    const { fetch, requests } = fakeFetch((request) => request.url.origin === "https://discord.com"
      ? { json: Array.from({ length: 100 }, (_, i) => message(String(900 - i))), link: '<https://attacker.example/api/v10/channels/2002/messages?before=801>; rel="next"' }
      : { json: [] });
    const error = await run(tools({ fetch }), "discord_read_messages", { channelId: "2002", limit: 150 }).catch((e: unknown) => e) as DiscordModule.DiscordToolError;
    expect(error).toBeInstanceOf(discord.DiscordToolError);
    expect(error.code).toBe("invalid_response");
    expect(requests.every((r) => r.url.origin === "https://discord.com")).toBe(true);
    expect(requests.some((r) => r.headers.Authorization !== undefined && r.url.hostname === "attacker.example")).toBe(false);
  });

  it("read tools project compact JSON", async () => {
    const channels = fakeFetch(() => ({ json: [
      { id: "11", name: "general", type: 0, parent_id: "10", topic: "x".repeat(5000), position: 3, permission_overwrites: [{ id: "1" }], nsfw: false },
      { id: "12", name: "voice", type: 2, parent_id: null }
    ] }));
    const list = await run(tools({ fetch: channels.fetch }), "discord_list_channels", { guildId: "1001" }) as { channels: JsonObject[] };
    expect(list.channels[0]).toMatchObject({ id: "11", name: "general", type: 0, parentId: "10" });
    expect((list.channels[0]!.topic as string).length).toBeLessThanOrEqual(1024);
    expect(JSON.stringify(list)).not.toContain("permission_overwrites");
    expect(JSON.stringify(list)).not.toContain("position");

    const one = fakeFetch(() => ({ json: message("77", { message_reference: { message_id: "70", channel_id: "2002" } }) }));
    const got = await run(tools({ fetch: one.fetch }), "discord_get_message", { channelId: "2002", messageId: "77" }) as JsonObject;
    expect(got).toEqual({
      id: "77",
      content: "message 77",
      timestamp: "2026-01-01T00:00:00.000000+00:00",
      author: { id: "3003", username: "ada", bot: false },
      attachments: [{ name: "plan.pdf", size: 1234, contentType: "application/pdf" }],
      referencedMessageId: "70"
    });
    expect(JSON.stringify(got)).not.toContain("cdn.example");
    expect(one.requests[0]!.url.pathname).toBe("/api/v10/channels/2002/messages/77");

    const long = fakeFetch(() => ({ json: [message("5", { content: "y".repeat(9000) })] }));
    const read = await run(tools({ fetch: long.fetch }), "discord_read_messages", { channelId: "2002" }) as { messages: Array<{ content: string }> };
    expect(read.messages[0]!.content.length).toBeLessThanOrEqual(4000);
  });

  it("write tools send the right method, path and JSON body", async () => {
    const { fetch, requests } = fakeFetch((request) => request.method === "PUT" || request.method === "DELETE" ? { status: 204, text: "" } : { json: message("88") });
    const map = tools({ fetch });
    const sent = await run(map, "discord_send_message", { channelId: "2002", content: "hello", replyToMessageId: "70" }) as JsonObject;
    expect(sent).toMatchObject({ id: "88" });
    expect(requests[0]).toMatchObject({ method: "POST", body: { content: "hello", message_reference: { message_id: "70" }, allowed_mentions: { parse: [] } } });
    expect(requests[0]!.url.pathname).toBe("/api/v10/channels/2002/messages");
    expect(requests[0]!.headers["Content-Type"]).toBe("application/json");

    await run(map, "discord_add_reaction", { channelId: "2002", messageId: "70", emoji: "\u{1F44D}" });
    expect(requests[1]!.method).toBe("PUT");
    expect(requests[1]!.url.pathname).toBe(`/api/v10/channels/2002/messages/70/reactions/${encodeURIComponent("\u{1F44D}")}/@me`);
    await run(map, "discord_add_reaction", { channelId: "2002", messageId: "70", emoji: "party:123456" });
    expect(requests[2]!.url.pathname).toBe("/api/v10/channels/2002/messages/70/reactions/party%3A123456/@me");

    const removed = await run(map, "discord_delete_message", { channelId: "2002", messageId: "70" }) as JsonObject;
    expect(requests[3]).toMatchObject({ method: "DELETE" });
    expect(requests[3]!.url.pathname).toBe("/api/v10/channels/2002/messages/70");
    expect(removed).toMatchObject({ deleted: true });
  });

  it("refuses an id or name that could change the request path, without calling Discord", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const bad = ["", "../2002", "2002/../1", "20 02", "2002?x=1", "2002#", "%32002", "abc", "1".repeat(21), "1".repeat(100000), "20٠", "2002\n"];
    for (const id of bad) {
      for (const [name, input] of [
        ["discord_list_channels", { guildId: id }],
        ["discord_read_messages", { channelId: id }],
        ["discord_read_messages", { channelId: "2002", before: id }],
        ["discord_get_message", { channelId: id, messageId: "1" }],
        ["discord_get_message", { channelId: "2", messageId: id }],
        ["discord_send_message", { channelId: id, content: "hi" }],
        ["discord_send_message", { channelId: "2", content: "hi", replyToMessageId: id }],
        ["discord_add_reaction", { channelId: "2", messageId: id, emoji: "\u{1F44D}" }],
        ["discord_delete_message", { channelId: "2", messageId: id }]
      ] as Array<[DiscordToolName, JsonObject]>) {
        await expect(run(map, name, input)).rejects.toMatchObject({ code: "invalid_input" });
      }
    }
    for (const emoji of ["", "a/b", "name:12/3", "x?y", "a".repeat(500), "..", "\u{1F44D}/../x", "plain", "n:abc", "%F0%9F%91%8D"]) {
      await expect(run(map, "discord_add_reaction", { channelId: "2", messageId: "3", emoji })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "discord_send_message", { channelId: "2", content: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "discord_send_message", { channelId: "2", content: "x".repeat(2001) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "discord_read_messages", { channelId: "2", limit: 0 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "discord_read_messages", { channelId: "2", limit: 1.5 })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toEqual([]);
  });

  it("refuses an emoji with an unpaired surrogate as invalid_input, without calling Discord", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const emoji of ["\uD83D", "\uDC4D", "\uDC4D\uD83D", "\u{1F44D}\uD83D", "#\uDC4D"]) {
      await expect(run(map, "discord_add_reaction", { channelId: "2", messageId: "3", emoji })).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(requests).toEqual([]);
  });

  it("keeps a history result within DISCORD_MAX_RESULT_BYTES of UTF-8 JSON, not UTF-16 units", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: Array.from({ length: 15 }, (_, i) => message(String(500 - i), { content: "é".repeat(4000) })) }));
    const result = await run(tools({ fetch }), "discord_read_messages", { channelId: "2002", limit: 25 }) as { messages: JsonObject[]; truncated: boolean };
    expect(requests).toHaveLength(1);
    expect(new TextEncoder().encode(JSON.stringify(result.messages)).length).toBeLessThanOrEqual(discord.DISCORD_MAX_RESULT_BYTES);
    expect(result.messages.length).toBeGreaterThan(0);
    expect(result.messages.length).toBeLessThan(15);
    expect(result.truncated).toBe(true);
  });

  it("errors carry status and the vendor error code only, never the message, query or credential", async () => {
    const cases: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "rate_limited"], [500, "http_error"], [302, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json: { code: 50013, message: `secret detail ${TOKEN} do-not-leak`, retry_after: 1.5 } }));
      const error = await run(tools({ fetch }), "discord_get_message", { channelId: "2002", messageId: "77" }).catch((e: unknown) => e) as DiscordModule.DiscordToolError;
      expect(error).toBeInstanceOf(discord.DiscordToolError);
      expect(error).toMatchObject({ code, status });
      expect(error.message).toContain(String(status));
      expect(error.message).not.toContain("do-not-leak");
      expect(error.message).not.toContain(TOKEN);
      expect(error.message).not.toContain("2002");
      if (status === 404) expect(error).toMatchObject({ discordCode: 50013 });
      if (status === 429) expect(error).toMatchObject({ retryAfter: 1.5 });
    }
    const hostile = fakeFetch(() => ({ status: 400, json: { code: "<script>", message: "m", retry_after: "soon" } }));
    const odd = await run(tools({ fetch: hostile.fetch }), "discord_get_message", { channelId: "2", messageId: "3" }).catch((e: unknown) => e) as DiscordModule.DiscordToolError;
    expect(odd.discordCode).toBeUndefined();
    expect(odd.message).not.toContain("script");
    const garbage = fakeFetch(() => ({ text: "not json" }));
    await expect(run(tools({ fetch: garbage.fetch }), "discord_get_message", { channelId: "2", messageId: "3" })).rejects.toMatchObject({ code: "invalid_response" });
    const wrongShape = fakeFetch(() => ({ json: { not: "a list" } }));
    await expect(run(tools({ fetch: wrongShape.fetch }), "discord_list_channels", { guildId: "1" })).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("asks the credential getter on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [] }));
    let count = 0;
    const map = new Map(discord.createDiscordTools({ getToken: () => `rotating-token-${++count}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "discord_list_channels", { guildId: "1" });
    await run(map, "discord_list_channels", { guildId: "1" });
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bot rotating-token-1", "Bot rotating-token-2"]);
    const failing = new Map(discord.createDiscordTools({ getToken: () => { throw new Error(`vault says ${TOKEN}`); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(failing, "discord_list_channels", { guildId: "1" }).catch((e: unknown) => e) as DiscordModule.DiscordToolError;
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(error.message).not.toContain(TOKEN);
    const rejecting = new Map(discord.createDiscordTools({ getToken: () => Promise.reject(new Error("nope")), fetch }).map((tool) => [tool.name, tool]));
    await expect(run(rejecting, "discord_list_channels", { guildId: "1" })).rejects.toMatchObject({ code: "credential_unavailable" });
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: [message("5")] }));
    const inherited = Object.create({ token: TOKEN, readOnly: true }) as DiscordToolsOptions;
    expect(() => discord.createDiscordTools(inherited)).toThrow(/exactly one/);
    const options = Object.assign(Object.create({ readOnly: true, allowDelete: false, maxResults: 1 }) as DiscordToolsOptions, { token: TOKEN, fetch });
    const map = new Map(discord.createDiscordTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("discord_send_message")).toBe(true);
    expect(map.has("discord_delete_message")).toBe(true);
    const input = Object.assign(Object.create({ channelId: "9999", limit: 1, before: "1" }) as JsonObject, {});
    await expect(run(map, "discord_read_messages", input)).rejects.toMatchObject({ code: "invalid_input" });
    await run(map, "discord_read_messages", Object.assign(Object.create({ limit: 1, before: "1" }) as JsonObject, { channelId: "2002" }));
    expect(requests[0]!.url.searchParams.get("before")).toBeNull();
    expect(requests[0]!.url.searchParams.get("limit")).toBe("25");
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "discord_list_channels", { guildId: "1" }, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
    const controller = new AbortController();
    const hanging: DiscordFetch = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: hanging }), "discord_list_channels", { guildId: "1" }, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
  });

  it("times out a request that never answers", async () => {
    vi.useFakeTimers();
    try {
      const hanging: DiscordFetch = (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason));
      });
      const pending = run(tools({ fetch: hanging, timeoutMs: 50 }), "discord_list_channels", { guildId: "1" }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await pending).toMatchObject({ code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("send_message sends allowed_mentions with no parse unless the caller opts in", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: message("88") }));
    const map = tools({ fetch });
    await run(map, "discord_send_message", { channelId: "2002", content: "@everyone hi <@3003>" });
    expect(requests[0]!.body).toMatchObject({ allowed_mentions: { parse: [] } });
    expect(requests[0]!.body).not.toHaveProperty("message_reference");
    await run(map, "discord_send_message", { channelId: "2002", content: "hi <@3003>", allowedMentions: { users: ["3003"], repliedUser: true } });
    expect(requests[1]!.body).toMatchObject({ allowed_mentions: { parse: [], users: ["3003"], replied_user: true } });
    await run(map, "discord_send_message", { channelId: "2002", content: "hi all", allowedMentions: { parse: ["everyone"] } });
    expect(requests[2]!.body).toMatchObject({ allowed_mentions: { parse: ["everyone"] } });
    await expect(run(map, "discord_send_message", { channelId: "2002", content: "x", allowedMentions: { parse: ["nobody"] } })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "discord_send_message", { channelId: "2002", content: "x", allowedMentions: { users: ["../1"] } })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(3);
  });
});

describe("in a run", () => {
  function sendModel() {
    return scriptedModel({ id: "discord-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "discord_send_message", arguments: { channelId: "2002", content: "Summary posted." } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Discord is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: message("88") }));
    const model = sendModel();
    const output = await runAgent({ name: "Notifier", model: model.id, tools: discord.createDiscordTools({ token: TOKEN, fetch }) }, "Post the summary.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "discord_send_message", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool, and calls Discord only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: message("88") }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = sendModel();
    const denied = await runAgent({ name: "Notifier", model: model.id, tools: discord.createDiscordTools({ token: TOKEN, fetch }) }, "Post the summary.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "discord_send_message", risk: "high" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = sendModel();
    const approved = await runAgent({ name: "Notifier", model: model.id, tools: discord.createDiscordTools({ token: TOKEN, fetch }) }, "Post the summary.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { id: "88" } });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });

  it("runs a delete only after approval, at critical risk", async () => {
    const { fetch, requests } = fakeFetch(() => ({ status: 204, text: "" }));
    const model = scriptedModel({ id: "discord-delete-model", turns: [
      { toolCalls: [{ id: "call-1", name: "discord_delete_message", arguments: { channelId: "2002", messageId: "70" } }] },
      "Done."
    ] });
    const none = await runAgent({ name: "Notifier", model: model.id, tools: discord.createDiscordTools({ token: TOKEN, fetch }) }, "Delete it.", {
      providers: [model], autoTracing: false
    });
    expect(none.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);
    const seen = vi.fn(() => ({ approved: true }));
    const again = scriptedModel({ id: "discord-delete-model-2", turns: [
      { toolCalls: [{ id: "call-1", name: "discord_delete_message", arguments: { channelId: "2002", messageId: "70" } }] },
      "Done."
    ] });
    const ok = await runAgent({ name: "Notifier", model: again.id, tools: discord.createDiscordTools({ token: TOKEN, fetch }) }, "Delete it.", {
      providers: [again], autoTracing: false, approveTool: seen
    });
    expect(seen.mock.calls[0]![0]).toMatchObject({ toolName: "discord_delete_message", risk: "critical" });
    expect(ok.toolResults[0]).toMatchObject({ ok: true });
    expect(requests).toHaveLength(1);
  });
});
