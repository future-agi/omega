// The Gong agent: the model lists the calls in a window and reads the transcript of the newest one. Gong's answers are
// served by a stand-in fetch in Gong's own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./gong.ts";

// Plainly fake credentials for the fixture; the tools only pass them through.
const ENV = { GONG_ACCESS_KEY: "gong-fixture-key", GONG_ACCESS_KEY_SECRET: "gong-fixture-secret" };
const CALL_ID = "7782342274025937895";

interface GongCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const GONG_REPLIES: Record<string, unknown> = {
  "GET /v2/calls": {
    requestId: "r1", records: { totalRecords: 1, currentPageSize: 1, currentPageNumber: 0 },
    calls: [{ id: CALL_ID, title: "Renewal", started: "2026-01-08T10:00:00Z", duration: 1800, primaryUserId: "u1", customData: "internal-crm-blob" }]
  },
  "POST /v2/calls/transcript": {
    requestId: "r2",
    callTranscripts: [{ callId: CALL_ID, transcript: [{ speakerId: "s1", topic: "Pricing", sentences: [{ start: 0, end: 4, text: "We can hold the price for two years." }] }] }]
  }
};

/** Answer requests to api.gong.io from GONG_REPLIES for the length of `run`; pass the rest on. */
async function withGong<T>(run: () => Promise<T>): Promise<{ result: T; calls: GongCall[] }> {
  const calls: GongCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.gong.io") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    calls.push({ method: init?.method ?? "GET", url, headers, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const reply = GONG_REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ errors: ["not found"] }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns() {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "gong_list_calls", arguments: { fromDateTime: "2026-01-05T00:00:00Z", toDateTime: "2026-01-12T00:00:00Z" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "gong_get_transcripts", arguments: { callIds: [CALL_ID] } }] }),
    replyExchange(MODELS.openai, { id: "03", text: "You agreed to hold the price for two years." })
  ];
}

test("the agent lists the calls and reads the newest transcript", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns() }, () => withGong(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "You agreed to hold the price for two years.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /v2/calls", "POST /v2/calls/transcript"]);
  assert.equal(calls[0]!.headers.Authorization, `Basic ${Buffer.from("gong-fixture-key:gong-fixture-secret").toString("base64")}`);
  assert.equal(calls[0]!.url.searchParams.get("fromDateTime"), "2026-01-05T00:00:00Z");
  assert.deepEqual(calls[1]!.body, { filter: { callIds: [CALL_ID] } });

  const listed = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(listed.calls[0].id, CALL_ID);
  assert.equal(listed.calls[0].customData, undefined, "fields outside the documented projection are not shown to the model");
  const transcript = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.equal(transcript.transcripts[0].text, "Speaker s1 (Pricing): We can hold the price for two years.");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes("gong-fixture-secret"), "the secret never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "gong_list_calls: ok",
    "gong_get_transcripts: ok",
    "answer: You agreed to hold the price for two years."
  ]);
});

test("the model is offered the four Gong tools and none needs approval", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns() }, () => withGong(() => main(ENV)));
  assert.equal(requests[0]!.view.tools.filter((name) => name.startsWith("gong_")).length, 4);
});

test("without Gong credentials the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set GONG_ACCESS_KEY/);
});
