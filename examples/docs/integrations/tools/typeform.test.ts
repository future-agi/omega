// The Typeform agent: the model finds the customer survey, reads its latest responses and asks to create a
// follow-up form; approveTool approves the form and it reaches Typeform with the token in its header. Typeform's
// answers are served by a stand-in fetch in Typeform's own response format; the model's turns are replayed in
// OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./typeform.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "typeform-fixture-not-a-token";
const ENV = { TYPEFORM_TOKEN: FIXTURE_TOKEN };
const FORM = "abc123";

interface TypeformCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: string;
}

/** Answer requests to api.typeform.com for the length of `run`; pass the rest on. */
async function withTypeform<T>(run: () => Promise<T>): Promise<{ result: T; calls: TypeformCall[] }> {
  const calls: TypeformCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.typeform.com") return previous(input, init);
    calls.push({ method: init?.method ?? "GET", url, headers: { ...(init?.headers as Record<string, string>) }, body: String(init?.body ?? "") });
    const route = `${init?.method ?? "GET"} ${url.pathname}`;
    if (route === "GET /forms") {
      return Response.json({ total_items: 1, page_count: 1, items: [{ id: FORM, title: "Customer survey", last_updated_at: "2026-11-01T10:00:00Z", _links: { display: "https://example.typeform.com/to/abc123" } }] });
    }
    if (route === `GET /forms/${FORM}/responses`) {
      return Response.json({
        total_items: 2,
        page_count: 1,
        items: [
          { token: "t2", response_id: "t2", submitted_at: "2026-11-02T09:05:00Z", metadata: { user_agent: "fixture" }, answers: [
            { field: { id: "f1", type: "short_text" }, type: "text", text: "Setup was easy." },
            { field: { id: "f2", type: "rating" }, type: "number", number: 5 },
            { field: { id: "f3", type: "email" }, type: "email", email: "ada@example.com" }
          ] },
          { token: "t1", response_id: "t1", submitted_at: "2026-11-01T08:00:00Z", answers: [
            { field: { id: "f1", type: "short_text" }, type: "text", text: "Docs need examples." },
            { field: { id: "f2", type: "rating" }, type: "number", number: 3 }
          ] }
        ]
      });
    }
    if (route === "POST /forms") return Response.json({ id: "zz9", title: "Follow-up", _links: { display: "https://example.typeform.com/to/zz9" } }, { status: 201 });
    return Response.json({ code: "FORM_NOT_FOUND", description: "no such form" }, { status: 404 });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(tool: string, args: Record<string, unknown>) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "typeform_list_forms", arguments: { search: "Customer survey" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "typeform_list_responses", arguments: { formId: FORM } }] }),
    replyExchange(MODELS.openai, { id: "03", toolCalls: [{ id: "c3", name: tool, arguments: args }] }),
    replyExchange(MODELS.openai, { id: "04", text: tool === "typeform_create_form" ? "Summarised two responses and created the follow-up form." : "A person has to do that." })
  ];
}

const FOLLOW_UP = { title: "Follow-up", fields: [{ title: "What should the docs cover next?", type: "long_text" }] };

test("the agent reads the latest responses and the approved follow-up form reaches Typeform", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay(
    { exchanges: turns("typeform_create_form", FOLLOW_UP) },
    () => withTypeform(() => main(ENV))
  );
  const { result, calls } = run;

  assert.equal(result.content, "Summarised two responses and created the follow-up form.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /forms", `GET /forms/${FORM}/responses`, "POST /forms"]);
  assert.equal(calls[0]!.url.searchParams.get("search"), "Customer survey");
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.deepEqual(JSON.parse(calls[2]!.body), FOLLOW_UP);

  const responses = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.equal(responses.responses[0].responseId, "t2");
  assert.deepEqual(responses.responses[1].answers, [
    { fieldId: "f1", type: "text", text: "Docs need examples." },
    { fieldId: "f2", type: "number", number: 3 }
  ]);
  const seen = JSON.stringify(requests.map((r) => r.view));
  assert.ok(!seen.includes("ada@example.com"), "email answers stay out of what the model sees");
  assert.ok(!seen.includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: typeform_create_form (high) yes",
    "typeform_list_forms: ok",
    "typeform_list_responses: ok",
    "typeform_create_form: ok",
    "answer: Summarised two responses and created the follow-up form."
  ]);
});

test("the example keeps the delete tool on, so the model is offered all five Typeform tools", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay(
    { exchanges: turns("typeform_create_form", FOLLOW_UP) },
    () => withTypeform(() => main(ENV))
  );
  const offered = requests[0]!.view.tools.filter((name) => name.startsWith("typeform_"));
  assert.equal(offered.length, 5);
  assert.ok(offered.includes("typeform_delete_responses"));
});

test("a delete the model asks for is refused by approveTool and never reaches Typeform", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay(
    { exchanges: turns("typeform_delete_responses", { formId: FORM, responseIds: ["t1"] }) },
    () => withTypeform(() => main(ENV))
  );
  assert.deepEqual(run.calls.map((c) => c.method), ["GET", "GET"]);
  assert.equal(run.result.toolResults[2]!.ok, false);
  const lines = log.mock.calls.map((call) => call.arguments[0]);
  assert.ok(lines.includes("approval: typeform_delete_responses (critical) no"), "approveTool was asked and refused the delete");
  assert.ok(lines.includes("typeform_delete_responses: refused"));
});

test("without TYPEFORM_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set TYPEFORM_TOKEN/);
});
