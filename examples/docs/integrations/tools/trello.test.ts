// The Trello agent: the model searches cards for the topic, asks to comment on the one it found,
// approveTool approves the comment, and the comment reaches Trello with the credential in its header.
// A request to archive the card is refused before any request leaves, and the delete tool is not offered. Trello's answers are served by a
// stand-in fetch in Trello's own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./trello.ts";

// Plainly fake credentials for the fixture; the tools only pass them through.
const ENV = { TRELLO_API_KEY: "fixture-trello-key", TRELLO_TOKEN: "fixture-trello-token" };

interface TrelloCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const TRELLO_REPLIES: Record<string, unknown> = {
  "GET /1/search": {
    cards: [{ id: "1001", name: "Launch checklist", desc: "Copy, assets, announcement.", idList: "2001", idBoard: "3001", url: "https://trello.com/c/abc", badges: { votes: 3 } }],
    boards: []
  },
  "POST /1/cards/1001/actions/comments": { id: "6001", date: "2023-06-09T10:00:00.000Z", data: { text: "The copy is approved." } }
};

/** Answer requests to api.trello.com from TRELLO_REPLIES for the length of `run`; pass the rest on. */
async function withTrello<T>(run: () => Promise<T>): Promise<{ result: T; calls: TrelloCall[] }> {
  const calls: TrelloCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.trello.com") return previous(input, init);
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    calls.push({ method: init?.method ?? "GET", url, headers: { ...(init?.headers as Record<string, string>) }, body });
    const reply = TRELLO_REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ error: "NOT_FOUND" }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(finalCall: { name: string; arguments: Record<string, unknown> }, answer: string) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "trello_search", arguments: { query: "launch checklist" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", ...finalCall }] }),
    replyExchange(MODELS.openai, { id: "03", text: answer })
  ];
}

const COMMENT = { name: "trello_add_comment", arguments: { cardId: "1001", text: "The copy is approved." } };

test("the agent finds the card, and the approved comment reaches Trello", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns(COMMENT, "Commented on the launch checklist card.") }, () => withTrello(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Commented on the launch checklist card.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /1/search", "POST /1/cards/1001/actions/comments"]);
  assert.equal(calls[0]!.url.searchParams.get("query"), "launch checklist");
  assert.equal(calls[0]!.headers.Authorization, 'OAuth oauth_consumer_key="fixture-trello-key", oauth_token="fixture-trello-token"');
  assert.equal(calls[0]!.url.searchParams.has("token"), false);
  assert.deepEqual(calls[1]!.body, { text: "The copy is approved." });

  const found = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(found.cards[0].name, "Launch checklist");
  assert.equal(found.cards[0].badges, undefined, "fields the agent does not need are dropped");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes("fixture-trello-token"), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: trello_add_comment (high) yes",
    "trello_search: ok",
    "trello_add_comment: ok",
    "answer: Commented on the launch checklist card."
  ]);
});

test("a request the policy does not allow is refused and never reaches Trello", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const archive = { name: "trello_update_card", arguments: { cardId: "1001", fields: { closed: true } } };
  const { result: run } = await withReplay({ exchanges: turns(archive, "The card needs a person to archive it.") }, () => withTrello(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: trello_update_card (high) no",
    "trello_search: ok",
    "trello_update_card: refused"
  ]);
});

test("the model is offered every Trello tool but delete", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns(COMMENT, "Done.") }, () => withTrello(() => main(ENV)));
  const offered = requests[0]!.view.tools.filter((name) => name.startsWith("trello_"));
  assert.equal(offered.length, 8);
  assert.ok(!offered.includes("trello_delete_card"));
});

test("without the credentials the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set TRELLO_API_KEY and TRELLO_TOKEN/);
  await assert.rejects(main({ TRELLO_API_KEY: "fixture-trello-key" }), /Set TRELLO_API_KEY and TRELLO_TOKEN/);
});
