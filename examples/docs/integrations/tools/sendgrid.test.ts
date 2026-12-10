// The SendGrid agent: the model lists the dynamic templates, picks Welcome, and asks to send one email
// with it; approveTool approves it, and the email reaches SendGrid with the key in its header. An email
// to anyone else is refused before any request leaves. SendGrid's answers are served by a stand-in fetch
// in SendGrid's own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./sendgrid.ts";

// A plainly fake key for the fixture; the tools only pass it through.
const FIXTURE_KEY = "sendgrid-fixture-not-a-key";
const ENV = { SENDGRID_API_KEY: FIXTURE_KEY, SENDGRID_FROM_EMAIL: "team@example.com", SENDGRID_TO_EMAIL: "ada@example.com" };

interface SendGridCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const TEMPLATES = {
  result: [
    { id: "d-0001", name: "Welcome", generation: "dynamic", updated_at: "2026-02-01 09:00:00", versions: [{ id: "v-1", active: 1, html_content: "<p>private body</p>" }] },
    { id: "d-0002", name: "Receipt", generation: "dynamic", updated_at: "2026-02-02 09:00:00", versions: [] }
  ],
  _metadata: { count: 2 }
};

/** Answer requests to api.sendgrid.com for the length of `run`; pass the rest on. */
async function withSendGrid<T>(run: () => Promise<T>): Promise<{ result: T; calls: SendGridCall[] }> {
  const calls: SendGridCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.sendgrid.com") return previous(input, init);
    const method = init?.method ?? "GET";
    const headers = { ...(init?.headers as Record<string, string>) };
    calls.push({ method, url, headers, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    if (method === "GET" && url.pathname === "/v3/templates") {
      return new Response(JSON.stringify(TEMPLATES), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (method === "POST" && url.pathname === "/v3/mail/send") return new Response(null, { status: 202 });
    return new Response(JSON.stringify({ errors: [{ message: "not found" }] }), { status: 404 });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(recipient: string) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "sendgrid_list_templates", arguments: {} }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "sendgrid_send_email", arguments: {
      to: [recipient], from: "team@example.com", templateId: "d-0001", dynamicTemplateData: { name: "Ada" }
    } }] }),
    replyExchange(MODELS.openai, { id: "03", text: recipient === "ada@example.com" ? "Sent the Welcome email to Ada." : "The email needs a person to approve it." })
  ];
}

test("the agent finds the Welcome template, and the approved email reaches SendGrid", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("ada@example.com") }, () => withSendGrid(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Sent the Welcome email to Ada.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /v3/templates", "POST /v3/mail/send"]);
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_KEY}`);
  assert.equal(calls[0]!.url.searchParams.get("generations"), "dynamic");
  assert.deepEqual(calls[1]!.body, {
    personalizations: [{ to: [{ email: "ada@example.com" }], dynamic_template_data: { name: "Ada" } }],
    from: { email: "team@example.com" },
    template_id: "d-0001"
  });

  const listed = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.deepEqual(listed.templates.map((x: { name: string; activeVersionId?: string }) => [x.name, x.activeVersionId]), [["Welcome", "v-1"], ["Receipt", undefined]]);
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes("private body"), "template content is not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_KEY), "the key never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: sendgrid_send_email (critical) yes",
    "sendgrid_list_templates: ok",
    "sendgrid_send_email: ok",
    "answer: Sent the Welcome email to Ada."
  ]);
});

test("an email to another address is refused and never reaches SendGrid", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("bob@example.com") }, () => withSendGrid(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: sendgrid_send_email (critical) no",
    "sendgrid_list_templates: ok",
    "sendgrid_send_email: refused"
  ]);
});

test("the model is offered the read tools and the send tool, and no delete tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("ada@example.com") }, () => withSendGrid(() => main(ENV)));
  assert.deepEqual(requests[0]!.view.tools.filter((name) => name.startsWith("sendgrid_")).sort(), [
    "sendgrid_get_stats", "sendgrid_list_suppressions", "sendgrid_list_templates", "sendgrid_send_email"
  ]);
});

test("without the three variables the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set SENDGRID_API_KEY/);
  await assert.rejects(main({ SENDGRID_API_KEY: FIXTURE_KEY, SENDGRID_FROM_EMAIL: "team@example.com" }), /SENDGRID_TO_EMAIL/);
});
