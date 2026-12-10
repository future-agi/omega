// The Mailchimp agent: the model looks the member up, asks to tag her, approveTool approves the tag,
// and the tag reaches Mailchimp with the key in its Basic header. Sending a campaign is refused before any
// request leaves. Mailchimp's answers are served by a stand-in fetch in Mailchimp's own response format;
// the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./mailchimp.ts";

// A plainly fake key and data center for the fixture; the tools only pass them through.
const FIXTURE_KEY = "mailchimp-fixture-not-a-key";
const ENV = { MAILCHIMP_API_KEY: FIXTURE_KEY, MAILCHIMP_SERVER_PREFIX: "us21" };
const LIST = "a1b2c3d4e5";
const MEMBER = createHash("md5").update("ada@example.com").digest("hex");

interface MailchimpCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const REPLIES: Record<string, { status: number; json?: unknown }> = {
  [`GET /3.0/lists/${LIST}/members/${MEMBER}`]: {
    status: 200,
    json: { id: MEMBER, email_address: "ada@example.com", list_id: LIST, status: "subscribed", ip_signup: "203.0.113.9", tags: [] }
  },
  [`POST /3.0/lists/${LIST}/members/${MEMBER}/tags`]: { status: 204 }
};

/** Answer requests to us21.api.mailchimp.com from REPLIES for the length of `run`; pass the rest on. */
async function withMailchimp<T>(run: () => Promise<T>): Promise<{ result: T; calls: MailchimpCall[] }> {
  const calls: MailchimpCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "us21.api.mailchimp.com") return previous(input, init);
    const method = init?.method ?? "GET";
    calls.push({ method, url, headers: { ...(init?.headers as Record<string, string>) }, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const reply = REPLIES[`${method} ${url.pathname}`];
    if (reply === undefined) return new Response(JSON.stringify({ title: "Resource Not Found", status: 404 }), { status: 404 });
    return new Response(reply.json === undefined ? null : JSON.stringify(reply.json), { status: reply.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(finalCall: { name: string; arguments: Record<string, unknown> }, text: string) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "mailchimp_get_member", arguments: { listId: LIST, email: "ada@example.com" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", ...finalCall }] }),
    replyExchange(MODELS.openai, { id: "03", text })
  ];
}

const TAG = { name: "mailchimp_tag_member", arguments: { listId: LIST, email: "ada@example.com", tags: ["vip"] } };
const SEND = { name: "mailchimp_send_campaign", arguments: { campaignId: "c0ffee" } };

test("the agent finds the member, and the approved tag reaches Mailchimp", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns(TAG, "Tagged ada@example.com as vip.") }, () => withMailchimp(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Tagged ada@example.com as vip.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [`GET /3.0/lists/${LIST}/members/${MEMBER}`, `POST /3.0/lists/${LIST}/members/${MEMBER}/tags`]);
  assert.equal(calls[0]!.headers.Authorization, `Basic ${Buffer.from(`omega:${FIXTURE_KEY}`).toString("base64")}`);
  assert.deepEqual(calls[1]!.body, { tags: [{ name: "vip", status: "active" }] });
  assert.ok(calls.every((c) => !c.url.pathname.includes("@")), "the email never appears in a path");

  const member = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(member.emailAddress, "ada@example.com");
  assert.equal(member.ipSignup, undefined, "the signup address is not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_KEY), "the key never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: mailchimp_tag_member (high) yes",
    "mailchimp_get_member: ok",
    "mailchimp_tag_member: ok",
    "answer: Tagged ada@example.com as vip."
  ]);
});

test("sending a campaign is refused and never reaches Mailchimp", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns(SEND, "Sending needs a person to approve it.") }, () => withMailchimp(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: mailchimp_send_campaign (critical) no",
    "mailchimp_get_member: ok",
    "mailchimp_send_campaign: refused"
  ]);
});

test("the model is offered every Mailchimp tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns(TAG, "Done.") }, () => withMailchimp(() => main(ENV)));
  assert.equal(requests[0]!.view.tools.filter((name) => name.startsWith("mailchimp_")).length, 10);
});

test("without the key and server prefix the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set MAILCHIMP_API_KEY/);
  await assert.rejects(main({ MAILCHIMP_API_KEY: FIXTURE_KEY }), /MAILCHIMP_SERVER_PREFIX/);
});
