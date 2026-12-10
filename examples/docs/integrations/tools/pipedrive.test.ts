// The Pipedrive agent: the model searches for the deal, asks to add a note, and approveTool approves a
// short note, which reaches Pipedrive with the API token in the x-api-token header and never in the URL.
// A note over the limit is refused before any request leaves. Pipedrive's answers are served by a
// stand-in fetch in Pipedrive's own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./pipedrive.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "pipedrive-fixture-not-a-token";
const ENV = { PIPEDRIVE_API_TOKEN: FIXTURE_TOKEN, PIPEDRIVE_COMPANY_DOMAIN: "fixture-co" };

interface PipedriveCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const PIPEDRIVE_REPLIES: Record<string, unknown> = {
  "GET /api/v2/itemSearch": { success: true, data: { items: [{ result_score: 0.9, item: { id: 42, type: "deal", title: "Acme renewal" } }] } },
  "POST /api/v1/notes": { success: true, data: { id: 901, content: "private text", deal_id: 42, add_time: "2024-05-01 10:00:00" } }
};

/** Answer requests to *.pipedrive.com from PIPEDRIVE_REPLIES for the length of `run`; pass the rest on. */
async function withPipedrive<T>(run: () => Promise<T>): Promise<{ result: T; calls: PipedriveCall[] }> {
  const calls: PipedriveCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "fixture-co.pipedrive.com") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    calls.push({ method: init?.method ?? "GET", url, headers, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const reply = PIPEDRIVE_REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ success: false, error: "NotFound" }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(content: string) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "pipedrive_search", arguments: { term: "Acme renewal", itemTypes: ["deal"] } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "pipedrive_add_note", arguments: { content, dealId: 42 } }] }),
    replyExchange(MODELS.openai, { id: "03", text: content.length <= 500 ? "Added the note to Acme renewal." : "That note needs a person to approve it." })
  ];
}

test("the agent finds the deal, and the approved note reaches Pipedrive", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("The customer asked for a discount.") }, () => withPipedrive(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Added the note to Acme renewal.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /api/v2/itemSearch", "POST /api/v1/notes"]);
  for (const call of calls) {
    assert.equal(call.headers["x-api-token"], FIXTURE_TOKEN);
    assert.ok(!call.url.href.includes(FIXTURE_TOKEN), "the token is never in the URL");
  }
  assert.equal(calls[0]!.url.searchParams.get("term"), "Acme renewal");
  assert.deepEqual(calls[1]!.body, { content: "The customer asked for a discount.", deal_id: 42 });

  const found = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.deepEqual(found.items, [{ score: 0.9, id: 42, type: "deal", title: "Acme renewal" }]);
  const note = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.equal(note.id, 901);
  assert.equal(note.content, undefined, "the note text is not echoed back");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: pipedrive_add_note (high) yes",
    "pipedrive_search: ok",
    "pipedrive_add_note: ok",
    "answer: Added the note to Acme renewal."
  ]);
});

test("a note over the limit is refused and never reaches Pipedrive", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("x".repeat(600)) }, () => withPipedrive(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: pipedrive_add_note (high) no",
    "pipedrive_search: ok",
    "pipedrive_add_note: refused"
  ]);
});

test("the model is offered all twelve Pipedrive tools, the delete tool included", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("ok") }, () => withPipedrive(() => main(ENV)));
  const names = requests[0]!.view.tools.filter((name) => name.startsWith("pipedrive_"));
  assert.equal(names.length, 12);
  assert.ok(names.includes("pipedrive_delete_deal"));
});

test("without the token and company domain the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set PIPEDRIVE_API_TOKEN/);
  await assert.rejects(main({ PIPEDRIVE_API_TOKEN: FIXTURE_TOKEN }), /PIPEDRIVE_COMPANY_DOMAIN/);
});
