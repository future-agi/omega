// The Twilio agent: the model lists the latest messages, asks to reply to the sender, approveTool approves
// the short reply, and it reaches Twilio form-encoded with the credentials in the Basic header. A reply
// over the limit is refused before any request leaves. Twilio's answers are served by a stand-in fetch in
// Twilio's own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./twilio.ts";

// Plainly fake credentials for the fixture; the tools only pass them through.
const ACCOUNT = "AC00000000000000000000000000000001";
const KEY = "key-fixture-user";
const SECRET = "key-fixture-not-a-secret";
const ENV = { TWILIO_ACCOUNT_SID: ACCOUNT, TWILIO_API_KEY_SID: KEY, TWILIO_API_KEY_SECRET: SECRET };
const ROOT = `/2010-04-01/Accounts/${ACCOUNT}`;

interface TwilioCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: URLSearchParams;
}

/** Answer requests to api.twilio.com for the length of `run`; pass the rest on. */
async function withTwilio<T>(run: () => Promise<T>): Promise<{ result: T; calls: TwilioCall[] }> {
  const calls: TwilioCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.twilio.com") return previous(input, init);
    calls.push({ method: init?.method ?? "GET", url, headers: { ...(init?.headers as Record<string, string>) }, body: new URLSearchParams(String(init?.body ?? "")) });
    const route = `${init?.method ?? "GET"} ${url.pathname}`;
    if (route === `GET ${ROOT}/Messages.json`) {
      return Response.json({
        messages: [{
          sid: "SM00000000000000000000000000000007", from: "+15550001111", to: "+15550002222", body: "Is my order shipped?", status: "received",
          direction: "inbound", date_sent: "Tue, 17 Nov 2026 10:00:00 +0000", price: "-0.0075", num_segments: "1"
        }],
        next_page_uri: null
      });
    }
    if (route === `POST ${ROOT}/Messages.json`) {
      return Response.json({ sid: "SM00000000000000000000000000000008", status: "queued", from: "+15550002222", to: "+15550001111", body: "It ships today." }, { status: 201 });
    }
    return Response.json({ code: 20404, message: "not found", status: 404 }, { status: 404 });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(body: string) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "twilio_list_messages", arguments: { to: "+15550002222" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "twilio_send_message", arguments: { to: "+15550001111", from: "+15550002222", body } }] }),
    replyExchange(MODELS.openai, { id: "03", text: body.length <= 160 ? "Replied: it ships today." : "A person has to send that reply." })
  ];
}

test("the agent reads the latest text and the approved reply reaches Twilio", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("It ships today.") }, () => withTwilio(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Replied: it ships today.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [`GET ${ROOT}/Messages.json`, `POST ${ROOT}/Messages.json`]);
  const basic = `Basic ${Buffer.from(`${KEY}:${SECRET}`).toString("base64")}`;
  assert.equal(calls[0]!.headers.Authorization, basic);
  assert.equal(calls[0]!.url.searchParams.get("To"), "+15550002222");
  assert.equal(calls[1]!.headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.deepEqual(Object.fromEntries(calls[1]!.body), { To: "+15550001111", From: "+15550002222", Body: "It ships today." });

  const listed = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.deepEqual(listed.messages[0], {
    sid: "SM00000000000000000000000000000007", from: "+15550001111", to: "+15550002222", body: "Is my order shipped?", status: "received",
    direction: "inbound", dateSent: "Tue, 17 Nov 2026 10:00:00 +0000"
  });
  assert.equal((listed.messages[0] as Record<string, unknown>).price, undefined, "vendor fields beyond the projection are not shown to the model");
  const views = JSON.stringify(requests.map((r) => r.view));
  assert.ok(!views.includes(SECRET) && !views.includes(Buffer.from(`${KEY}:${SECRET}`).toString("base64")), "the credentials never reach the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: twilio_send_message (critical) yes",
    "twilio_list_messages: ok",
    "twilio_send_message: ok",
    "answer: Replied: it ships today."
  ]);
});

test("a reply over the limit is refused and never reaches Twilio", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("x".repeat(161)) }, () => withTwilio(() => main(ENV)));
  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.equal(log.mock.calls[0]!.arguments[0], "approval: twilio_send_message (critical) no");
});

test("allowDelete is off in the example, so the model is offered four Twilio tools and no delete tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("ok") }, () => withTwilio(() => main(ENV)));
  const offered = requests[0]!.view.tools.filter((name) => name.startsWith("twilio_"));
  assert.equal(offered.length, 4);
  assert.ok(!offered.includes("twilio_delete_message"));
});

test("without the Twilio variables the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set TWILIO_ACCOUNT_SID/);
});
