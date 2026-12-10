// The YouTube page's example against a fake YouTube API and recorded OpenAI replies: the read runs unasked,
// a comment reply runs after approval, and any other write is refused before a request is sent.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import type { YouTubeFetch } from "@omega/core";
import { approveTool, main } from "./youtube.ts";

const TOKEN = "docs-example-token";
const VIDEO = "abcdefghijk";
const TOOLS = ["youtube_search", "youtube_get_videos", "youtube_get_channel", "youtube_list_playlist_items", "youtube_list_comment_threads", "youtube_list_captions", "youtube_reply_to_comment", "youtube_add_to_playlist", "youtube_delete_comment"];

interface Sent { method: string; url: string; authorization: string | undefined; body: unknown }

function fakeYouTube() {
  const sent: Sent[] = [];
  const fetch: YouTubeFetch = async (url, init) => {
    sent.push({ method: init.method, url, authorization: init.headers.authorization, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const reply = init.method === "POST"
      ? { id: "Ugnew0001", snippet: { textDisplay: "Thanks for watching!", authorDisplayName: "Channel owner" } }
      : { items: [{ id: VIDEO, snippet: { title: "Launch day", channelId: "UCabcdefghijklmnopqrstuv", channelTitle: "Fixture channel" }, statistics: { viewCount: "10" } }] };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, sent };
}

const read = replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "call_1", name: "youtube_get_videos", arguments: { ids: [VIDEO] } }] }, { tools: TOOLS });

interface Call { id: string; name: string; arguments: Record<string, unknown> }

async function run(t: TestContext, second: Call, answer: string, seen: string, question: string) {
  const said = t.mock.method(console, "log", () => {});
  const youtube = fakeYouTube();
  process.env.YOUTUBE_ACCESS_TOKEN = TOKEN;
  try {
    const { result } = await withReplay({ exchanges: [
      read,
      replyExchange(MODELS.openai, { id: "02", toolCalls: [second] }, { toolResultIncludes: ["Launch day"] }),
      replyExchange(MODELS.openai, { id: "03", text: answer }, { toolResultIncludes: [seen] })
    ] }, () => main(question, youtube.fetch));
    return { result, sent: youtube.sent, lines: said.mock.calls.map((call) => call.arguments[0]) };
  } finally {
    delete process.env.YOUTUBE_ACCESS_TOKEN;
  }
}

test("the read runs unasked, and the reply runs once the handler approves it", async (t) => {
  const reply = { id: "call_2", name: "youtube_reply_to_comment", arguments: { parentId: "Ugfixture01", text: "Thanks for watching!" } };
  const { result, sent, lines } = await run(t, reply, "I replied to the comment.", "Ugnew0001", "Reply to comment Ugfixture01 on video abcdefghijk with a thank-you.");
  assert.deepEqual(lines, [
    "approval asked: youtube_reply_to_comment (high)",
    "youtube_get_videos: done",
    "youtube_reply_to_comment: done",
    "answer: I replied to the comment."
  ]);
  assert.deepEqual(sent.map((item) => item.method), ["GET", "POST"]);
  assert.deepEqual(sent[1]!.body, { snippet: { parentId: "Ugfixture01", textOriginal: "Thanks for watching!" } });
  assert.ok(sent.every((item) => item.authorization === `Bearer ${TOKEN}`));
  assert.ok(sent.every((item) => !item.url.includes(TOKEN)));
  assert.ok(!JSON.stringify(result).includes(TOKEN));
});

test("the handler refuses any other write, and nothing is sent for it", async (t) => {
  const add = { id: "call_2", name: "youtube_add_to_playlist", arguments: { playlistId: "PLfixtureplaylist01", videoId: VIDEO } };
  const { result, sent, lines } = await run(t, add, "Only replies are allowed, so I left the playlist alone.", "Only comment replies are allowed.", "Add the video to my playlist.");
  assert.equal(lines[0], "approval asked: youtube_add_to_playlist (high)");
  assert.deepEqual(sent.map((item) => item.method), ["GET"]);
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok]), [["youtube_get_videos", true], ["youtube_add_to_playlist", false]]);
});

test("the example stops before any request when YOUTUBE_ACCESS_TOKEN is not set", async () => {
  delete process.env.YOUTUBE_ACCESS_TOKEN;
  await assert.rejects(main("Anything."), /Set YOUTUBE_ACCESS_TOKEN/);
  assert.equal(typeof approveTool, "function");
});
