// The Front agent: the model lists the unassigned conversations of one inbox, reads the newest messages
// of the first, comments on it, assigns it to a teammate and tags it, and approveTool approves each write,
// including the customer-visible reply, which reaches Front with the token in its header and
// options.archive false. Front's answers are served by a stand-in fetch in Front's own response format;
// the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./front.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "front-fixture-not-a-token";
const ENV = { FRONT_API_TOKEN: FIXTURE_TOKEN };
const INBOX = "inb_1a2b";
const CONVERSATION = "cnv_5c6d";
const TEAMMATE = "tea_7e8f";
const TAG = "tag_9g0h";

interface FrontCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

/** Answer requests to api2.frontapp.com for the length of `run`; pass the rest on. */
async function withFront<T>(run: () => Promise<T>): Promise<{ result: T; calls: FrontCall[] }> {
  const calls: FrontCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api2.frontapp.com") return previous(input, init);
    const method = init?.method ?? "GET";
    calls.push({ method, url, headers: { ...(init?.headers as Record<string, string>) }, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const route = `${method} ${url.pathname}`;
    if (route === `GET /inboxes/${INBOX}/conversations`) {
      return Response.json({
        _pagination: { next: null },
        _results: [{ id: CONVERSATION, subject: "Where is my order?", status: "unassigned", assignee: null, recipient: { handle: "jane@example.com", role: "from" }, tags: [], is_private: false, created_at: 1763700000 }]
      });
    }
    if (route === `GET /conversations/${CONVERSATION}/messages`) {
      return Response.json({
        _pagination: { next: null },
        _results: [{ id: "msg_1", type: "email", is_inbound: true, created_at: 1763700001, subject: "Where is my order?", blurb: "Order 1001 has not arrived", author: null, recipients: [{ handle: "jane@example.com", role: "from" }], body: "<p>Order 1001 has not arrived.</p>" }]
      });
    }
    if (route === `POST /conversations/${CONVERSATION}/comments`) return Response.json({ id: "com_1", posted_at: 1763700100, body: "Checking the carrier." }, { status: 201 });
    if (route === "GET /teammates") return Response.json({ _results: [{ id: TEAMMATE, email: "sam@example.com", username: "sam", first_name: "Sam", last_name: "Lee", is_available: true, type: "user" }] });
    if (route === `PUT /conversations/${CONVERSATION}/assignee`) return new Response(null, { status: 204 });
    if (route === "GET /tags") return Response.json({ _pagination: { next: null }, _results: [{ id: TAG, name: "shipping", description: null, is_private: false }] });
    if (route === `POST /conversations/${CONVERSATION}/tags`) return new Response(null, { status: 204 });
    if (route === `POST /conversations/${CONVERSATION}/messages`) return Response.json({ status: "accepted", message_uid: "uid1234" }, { status: 202 });
    return Response.json({ _error: { status: 404, title: "Not found", message: "No such route", details: [] } }, { status: 404 });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(replyBody: string) {
  const call = (id: string, name: string, args: Record<string, unknown>) => replyExchange(MODELS.openai, { id, toolCalls: [{ id: `c${id}`, name, arguments: args }] });
  return [
    call("01", "front_list_conversations", { inboxId: INBOX, statuses: ["unassigned"] }),
    call("02", "front_list_messages", { conversationId: CONVERSATION, limit: 5 }),
    call("03", "front_add_comment", { conversationId: CONVERSATION, body: "Checking the carrier." }),
    call("04", "front_list_teammates", {}),
    call("05", "front_assign_conversation", { conversationId: CONVERSATION, assigneeId: TEAMMATE }),
    call("06", "front_list_tags", {}),
    call("07", "front_tag_conversation", { conversationId: CONVERSATION, tagIds: [TAG] }),
    call("08", "front_send_reply", { conversationId: CONVERSATION, body: replyBody }),
    replyExchange(MODELS.openai, { id: "09", text: "Triaged cnv_5c6d and replied to the customer." })
  ];
}

test("the agent triages the conversation and the approved reply reaches Front without archiving it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("Thanks Jane, we are checking the carrier.") }, () => withFront(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Triaged cnv_5c6d and replied to the customer.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [
    `GET /inboxes/${INBOX}/conversations`,
    `GET /conversations/${CONVERSATION}/messages`,
    `POST /conversations/${CONVERSATION}/comments`,
    "GET /teammates",
    `PUT /conversations/${CONVERSATION}/assignee`,
    "GET /tags",
    `POST /conversations/${CONVERSATION}/tags`,
    `POST /conversations/${CONVERSATION}/messages`
  ]);
  for (const call of calls) {
    assert.equal(call.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
    assert.equal(call.url.origin, "https://api2.frontapp.com");
  }
  assert.equal(calls[0]!.url.searchParams.get("q[statuses]"), "unassigned");
  assert.deepEqual(calls[4]!.body, { assignee_id: TEAMMATE });
  assert.deepEqual(calls[6]!.body, { tag_ids: [TAG] });
  assert.deepEqual(calls[7]!.body, { body: "Thanks Jane, we are checking the carrier.", options: { archive: false } });

  const conversations = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(conversations.conversations[0].id, CONVERSATION);
  assert.equal(conversations.truncated, false);
  const messages = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.equal(messages.messages[0].body, "Order 1001 has not arrived.");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.ok(lines.includes("approval: front_add_comment (high) yes"));
  assert.ok(lines.includes("approval: front_send_reply (critical) yes"));
  assert.equal(lines.at(-1), "answer: Triaged cnv_5c6d and replied to the customer.");
});

test("the model is offered every Front tool except the delete tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("Hello") }, () => withFront(() => main(ENV)));
  const names = requests[0]!.view.tools.filter((name) => name.startsWith("front_"));
  assert.equal(names.length, 9);
  assert.ok(!names.includes("front_untag_conversation"));
});

test("without FRONT_API_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set FRONT_API_TOKEN/);
});
