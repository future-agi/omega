// The Discord agent: the model reads the channel's latest messages, writes a one-line summary, and
// approveTool approves the post, which reaches Discord with the token in its header and nobody pinged.
// A post to any other channel is refused before any request leaves. Discord's answers are served by a
// stand-in fetch in Discord's own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./discord.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "discord-fixture-not-a-token";
const CHANNEL = "2002";
const ENV = { DISCORD_BOT_TOKEN: FIXTURE_TOKEN, DISCORD_CHANNEL_ID: CHANNEL };

interface DiscordCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const MESSAGES = [
  { id: "3002", channel_id: CHANNEL, content: "Deploy finished.", timestamp: "2026-03-01T10:05:00.000000+00:00", author: { id: "11", username: "ada", bot: false, avatar: "avatar-hash" }, attachments: [], embeds: [] },
  { id: "3001", channel_id: CHANNEL, content: "Starting the deploy.", timestamp: "2026-03-01T10:00:00.000000+00:00", author: { id: "12", username: "grace", bot: false }, attachments: [], embeds: [] }
];

/** Answer requests to discord.com for the length of `run`; pass the rest on. */
async function withDiscord<T>(run: () => Promise<T>): Promise<{ result: T; calls: DiscordCall[] }> {
  const calls: DiscordCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "discord.com") return previous(input, init);
    const method = init?.method ?? "GET";
    const headers = { ...(init?.headers as Record<string, string>) };
    calls.push({ method, url, headers, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
    if (method === "GET" && url.pathname === `/api/v10/channels/${CHANNEL}/messages`) return json(MESSAGES);
    if (method === "POST" && url.pathname === `/api/v10/channels/${CHANNEL}/messages`) {
      return json({ id: "3003", channel_id: CHANNEL, content: "posted", timestamp: "2026-03-01T10:06:00.000000+00:00", author: { id: "99", username: "digest-bot", bot: true } });
    }
    return new Response(JSON.stringify({ code: 10003, message: "Unknown Channel" }), { status: 404 });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(postTo: string) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "discord_read_messages", arguments: { channelId: CHANNEL, limit: 10 } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "discord_send_message", arguments: { channelId: postTo, content: "Ada deployed; the deploy finished." } }] }),
    replyExchange(MODELS.openai, { id: "03", text: postTo === CHANNEL ? "Posted the summary." : "The post needs a person to approve it." })
  ];
}

test("the agent reads the channel, and the approved summary is posted without pinging anyone", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns(CHANNEL) }, () => withDiscord(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Posted the summary.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [
    `GET /api/v10/channels/${CHANNEL}/messages`,
    `POST /api/v10/channels/${CHANNEL}/messages`
  ]);
  assert.equal(calls[0]!.headers.Authorization, `Bot ${FIXTURE_TOKEN}`);
  assert.equal(calls[0]!.url.searchParams.get("limit"), "10");
  assert.deepEqual(calls[1]!.body, { content: "Ada deployed; the deploy finished.", allowed_mentions: { parse: [] } });

  const history = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.deepEqual(history.messages.map((m: { id: string }) => m.id), ["3002", "3001"]);
  assert.equal(history.messages[0].author.avatar, undefined, "vendor fields beyond the projection are not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: discord_send_message (high) yes",
    "discord_read_messages: ok",
    "discord_send_message: ok",
    "answer: Posted the summary."
  ]);
});

test("a post to another channel is refused and never reaches Discord", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("9009") }, () => withDiscord(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: discord_send_message (high) no",
    "discord_read_messages: ok",
    "discord_send_message: refused"
  ]);
});

test("a post that asks to ping is refused even in the digest channel and never reaches Discord", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const exchanges = [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "discord_read_messages", arguments: { channelId: CHANNEL, limit: 10 } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "discord_send_message", arguments: { channelId: CHANNEL, content: "@everyone the deploy finished.", allowedMentions: { parse: ["everyone"] } } }] }),
    replyExchange(MODELS.openai, { id: "03", text: "The post needs a person to approve it." })
  ];
  const { result: run } = await withReplay({ exchanges }, () => withDiscord(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: discord_send_message (high) no",
    "discord_read_messages: ok",
    "discord_send_message: refused"
  ]);
});

test("the model is offered the read and write tools, and no delete tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns(CHANNEL) }, () => withDiscord(() => main(ENV)));
  assert.deepEqual(requests[0]!.view.tools.filter((name) => name.startsWith("discord_")).sort(), [
    "discord_add_reaction", "discord_get_message", "discord_list_channels", "discord_read_messages", "discord_send_message"
  ]);
});

test("without DISCORD_BOT_TOKEN and DISCORD_CHANNEL_ID the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set DISCORD_BOT_TOKEN/);
  await assert.rejects(main({ DISCORD_BOT_TOKEN: FIXTURE_TOKEN }), /DISCORD_CHANNEL_ID/);
});
