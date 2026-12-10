// The Intercom agent: the model reads a conversation, asks to reply, and approveTool approves an internal note, which
// reaches Intercom with the token in its header and the pinned Intercom-Version. A reply to the customer is refused before
// any request leaves. Intercom's answers are served by a stand-in fetch in Intercom's own response format; the model's
// turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./intercom.ts";

// Plainly fake values for the fixture; the tools only pass them through.
const FIXTURE_TOKEN = "intercom-fixture-not-a-token";
const ENV = { INTERCOM_ACCESS_TOKEN: FIXTURE_TOKEN, INTERCOM_ADMIN_ID: "42" };

interface IntercomCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const CONVERSATION = {
  type: "conversation", id: "123456", title: "Printer", state: "open", open: true, admin_assignee_id: 42,
  source: { body: "<p>My printer is on fire.</p>", author: { type: "user", id: "6657abc0001" } },
  conversation_parts: { total_count: 1, conversation_parts: [{ id: "p1", part_type: "comment", body: "<p>Calling the vendor.</p>", author: { type: "admin", id: "42", name: "Grace" } }] },
  custom_attributes: { plan: "enterprise" }
};

/** Answer requests to api.intercom.io for the length of `run`; pass the rest on. */
async function withIntercom<T>(run: () => Promise<T>): Promise<{ result: T; calls: IntercomCall[] }> {
  const calls: IntercomCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.intercom.io") return previous(input, init);
    calls.push({ method: init?.method ?? "GET", url, headers: { ...(init?.headers as Record<string, string>) }, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    if (url.pathname === "/conversations/123456" || url.pathname === "/conversations/123456/reply") {
      return new Response(JSON.stringify(CONVERSATION), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ type: "error.list", errors: [{ code: "not_found" }] }), { status: 404 });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(type: "note" | "comment") {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "intercom_get_conversation", arguments: { id: "123456" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "intercom_reply", arguments: { conversationId: "123456", adminId: "42", body: "Printer fire; vendor called.", type } }] }),
    replyExchange(MODELS.openai, { id: "03", text: type === "note" ? "Left a note for the team." : "Messaging the customer needs a person to approve it." })
  ];
}

test("the agent reads the conversation, and the approved note reaches Intercom", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("note") }, () => withIntercom(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Left a note for the team.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /conversations/123456", "POST /conversations/123456/reply"]);
  for (const call of calls) {
    assert.equal(call.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
    assert.equal(call.headers["Intercom-Version"], "2.11");
    assert.ok(!call.url.href.includes(FIXTURE_TOKEN), "the token is never in the URL");
  }
  assert.deepEqual(calls[1]!.body, { message_type: "note", type: "admin", admin_id: "42", body: "Printer fire; vendor called." });

  const conversation = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(conversation.body, "My printer is on fire.");
  assert.equal(conversation.custom_attributes, undefined, "fields outside the projection are not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: intercom_reply (high) yes",
    "intercom_get_conversation: ok",
    "intercom_reply: ok",
    "answer: Left a note for the team."
  ]);
});

test("a reply to the customer is refused and never reaches Intercom", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("comment") }, () => withIntercom(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: intercom_reply (high) no",
    "intercom_get_conversation: ok",
    "intercom_reply: refused"
  ]);
});

test("the model is offered the Intercom tools, and no delete tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("note") }, () => withIntercom(() => main(ENV)));
  const names = requests[0]!.view.tools.filter((name) => name.startsWith("intercom_"));
  assert.equal(names.length, 8);
  assert.ok(!names.includes("intercom_delete_contact"));
});

test("without the Intercom settings the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set INTERCOM_ACCESS_TOKEN/);
});
