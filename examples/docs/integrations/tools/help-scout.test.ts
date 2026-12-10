// The Help Scout agent: the model lists the active conversations in one mailbox, reads the newest one's threads, and
// asks for an internal note and then a customer-visible reply that sets the status to pending. approveTool approves
// both, and each reaches Help Scout with the token in the Bearer header. A reply that sets another status is refused
// before any request leaves. Help Scout's answers are served by a stand-in fetch in Help Scout's own response format;
// the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./help-scout.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "help-scout-fixture-not-a-token";
const ENV = { HELP_SCOUT_ACCESS_TOKEN: FIXTURE_TOKEN, HELP_SCOUT_MAILBOX_ID: "11" };

interface HelpScoutCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const REPLIES: Record<string, { status: number; json?: unknown; headers?: Record<string, string> }> = {
  "GET /v3/conversations": {
    status: 200,
    json: { _embedded: { conversations: [{
      id: 1001, number: 7, subject: "Printer on fire", preview: "The printer is on fire", status: "active", mailboxId: 11,
      primaryCustomer: { id: 9, first: "Grace", last: "Hopper", email: "grace@example.com", phone: "555-0100" }, tags: [{ tag: "urgent" }]
    }] } }
  },
  "GET /v3/conversations/1001/threads": {
    status: 200,
    json: { _embedded: { threads: [{ id: 31, type: "customer", status: "active", body: "Please help, it is on fire.", customer: { id: 9, email: "grace@example.com" } }] } }
  },
  "POST /v2/conversations/1001/notes": { status: 201, headers: { "Resource-Id": "32" } },
  "POST /v2/conversations/1001/reply": { status: 201, headers: { "Resource-Id": "33" } }
};

/** Answer requests to api.helpscout.net from REPLIES for the length of `run`; pass the rest on. */
async function withHelpScout<T>(run: () => Promise<T>): Promise<{ result: T; calls: HelpScoutCall[] }> {
  const calls: HelpScoutCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.helpscout.net") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    calls.push({ method: init?.method ?? "GET", url, headers, body });
    const reply = REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    if (reply === undefined) return new Response("{}", { status: 404 });
    return new Response(reply.json === undefined ? null : JSON.stringify(reply.json), {
      status: reply.status,
      headers: { "content-type": "application/hal+json", ...reply.headers }
    });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(replyStatus: string) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "help_scout_list_conversations", arguments: { mailboxId: "11", status: "active" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "help_scout_list_threads", arguments: { conversationId: "1001" } }] }),
    replyExchange(MODELS.openai, { id: "03", toolCalls: [{ id: "c3", name: "help_scout_add_note", arguments: { conversationId: "1001", text: "The printer is on fire; replying now." } }] }),
    replyExchange(MODELS.openai, {
      id: "04",
      toolCalls: [{ id: "c4", name: "help_scout_reply_conversation", arguments: { conversationId: "1001", customerId: "9", text: "Please unplug it; we are on our way.", status: replyStatus } }]
    }),
    replyExchange(MODELS.openai, { id: "05", text: replyStatus === "pending" ? "Noted and replied on conversation 1001." : "The closing reply needs a person to approve it." })
  ];
}

test("the agent reads the active conversations, notes the newest and sends the approved pending reply", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("pending") }, () => withHelpScout(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Noted and replied on conversation 1001.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [
    "GET /v3/conversations", "GET /v3/conversations/1001/threads", "POST /v2/conversations/1001/notes", "POST /v2/conversations/1001/reply"
  ]);
  assert.deepEqual(Object.fromEntries(calls[0]!.url.searchParams), { inboxId: "11", status: "active" });
  for (const call of calls) assert.equal(call.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.deepEqual(calls[2]!.body, { text: "The printer is on fire; replying now." });
  assert.deepEqual(calls[3]!.body, { customer: { id: 9 }, text: "Please unplug it; we are on our way.", status: "pending" });

  const listed = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(listed.conversations[0].id, 1001);
  assert.deepEqual(listed.conversations[0].tags, ["urgent"]);
  assert.equal(listed.conversations[0].primaryCustomer.phone, undefined, "a phone number is not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: help_scout_add_note (high) yes",
    "approval: help_scout_reply_conversation (critical) yes",
    "help_scout_list_conversations: ok",
    "help_scout_list_threads: ok",
    "help_scout_add_note: ok",
    "help_scout_reply_conversation: ok",
    "answer: Noted and replied on conversation 1001."
  ]);
});

test("a reply that closes the conversation is refused and never reaches Help Scout", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("closed") }, () => withHelpScout(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET", "GET", "POST"]);
  assert.equal(run.result.toolResults[3]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 2), [
    "approval: help_scout_add_note (high) yes",
    "approval: help_scout_reply_conversation (critical) no"
  ]);
});

test("the model is offered every Help Scout tool but the delete tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("pending") }, () => withHelpScout(() => main(ENV)));
  assert.equal(requests[0]!.view.tools.filter((name) => name.startsWith("help_scout_")).length, 8);
  assert.ok(!requests[0]!.view.tools.includes("help_scout_delete_conversation"));
});

test("without HELP_SCOUT_MAILBOX_ID the example stops before building the tools", async () => {
  await assert.rejects(main({ HELP_SCOUT_ACCESS_TOKEN: FIXTURE_TOKEN }), /Set HELP_SCOUT_ACCESS_TOKEN/);
});
