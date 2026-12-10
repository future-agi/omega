// The Zoom agent: the model lists the upcoming meetings, asks to create one, and approveTool approves a short
// meeting, which reaches Zoom with the token in its header. A meeting over the limit is refused before any
// request leaves. Zoom's answers are served by a stand-in fetch in Zoom's own response format; the model's turns
// are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./zoom.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "zoom-fixture-not-a-token";
const ENV = { ZOOM_ACCESS_TOKEN: FIXTURE_TOKEN };

interface ZoomCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const ZOOM_REPLIES: Record<string, unknown> = {
  "GET /v2/users/me/meetings": { meetings: [{ id: 81234567890, topic: "Standup", start_time: "2024-05-03T08:00:00Z", duration: 15, join_url: "https://zoom.us/j/81234567890" }], next_page_token: "" },
  "POST /v2/users/me/meetings": { id: 89999999999, topic: "Roadmap review", type: 2, start_time: "2024-05-03T09:00:00Z", duration: 30, join_url: "https://zoom.us/j/89999999999", start_url: "https://zoom.us/s/89999999999?zak=hidden" }
};

/** Answer requests to api.zoom.us from ZOOM_REPLIES for the length of `run`; pass the rest on. */
async function withZoom<T>(run: () => Promise<T>): Promise<{ result: T; calls: ZoomCall[] }> {
  const calls: ZoomCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.zoom.us") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    calls.push({ method: init?.method ?? "GET", url, headers, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const reply = ZOOM_REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ code: 3001, message: "not found" }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(duration: number) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "zoom_list_meetings", arguments: { type: "upcoming" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "zoom_create_meeting", arguments: { topic: "Roadmap review", start_time: "2024-05-03T09:00:00Z", duration } }] }),
    replyExchange(MODELS.openai, { id: "03", text: duration <= 60 ? "Scheduled Roadmap review." : "That meeting needs a person to approve it." })
  ];
}

test("the agent lists the meetings, and the approved meeting reaches Zoom", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns(30) }, () => withZoom(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Scheduled Roadmap review.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /v2/users/me/meetings", "POST /v2/users/me/meetings"]);
  for (const call of calls) {
    assert.equal(call.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
    assert.ok(!call.url.href.includes(FIXTURE_TOKEN), "the token is never in the URL");
  }
  assert.equal(calls[0]!.url.searchParams.get("type"), "upcoming");
  assert.deepEqual(calls[1]!.body, { topic: "Roadmap review", start_time: "2024-05-03T09:00:00Z", duration: 30, type: 2 });

  const listed = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(listed.meetings[0].topic, "Standup");
  const created = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.equal(created.id, 89999999999);
  assert.ok(!JSON.stringify(created).includes("zak="), "the host's start link is never shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: zoom_create_meeting (high) yes",
    "zoom_list_meetings: ok",
    "zoom_create_meeting: ok",
    "answer: Scheduled Roadmap review."
  ]);
});

test("a meeting over the limit is refused and never reaches Zoom", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns(120) }, () => withZoom(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: zoom_create_meeting (high) no",
    "zoom_list_meetings: ok",
    "zoom_create_meeting: refused"
  ]);
});

test("the model is offered the Zoom tools, and no delete tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns(30) }, () => withZoom(() => main(ENV)));
  const names = requests[0]!.view.tools.filter((name) => name.startsWith("zoom_"));
  assert.equal(names.length, 6);
  assert.ok(!names.includes("zoom_delete_meeting"));
});

test("without ZOOM_ACCESS_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set ZOOM_ACCESS_TOKEN/);
});
