// The monday.com agent: the model reads an item, asks to post an update, approveTool approves, and the update
// reaches monday.com with the token in its header. Any other change is refused before a request leaves.
// monday.com's answers are served by a stand-in fetch in its GraphQL response format; the model's turns are
// replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./monday.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "fixture-monday-token";
const ENV = { MONDAY_TOKEN: FIXTURE_TOKEN };
const ITEM = "1234567890";

interface MondayCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: { query: string; variables: Record<string, unknown> };
}

/** Answer a monday.com request by the operation its fixed document names. */
function reply(call: MondayCall): unknown {
  if (call.body.query.includes("create_update")) return { data: { create_update: { id: "777" } } };
  if (call.body.query.includes("items(ids")) {
    return { data: { items: [{ id: ITEM, name: "Launch note", state: "active", board: { id: "55" }, group: { id: "topics", title: "Topics" }, creator: { name: "Hidden" }, column_values: [{ id: "status", type: "status", text: "Done", value: "{\"index\":1}" }] }] } };
  }
  return { errors: [{ message: "not supported by the stand-in", extensions: { code: "ResourceNotFoundException" } }] };
}

/** Answer requests to api.monday.com from `reply` for the length of `run`; pass the rest on. */
async function withMonday<T>(run: () => Promise<T>): Promise<{ result: T; calls: MondayCall[] }> {
  const calls: MondayCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.monday.com") return previous(input, init);
    const call: MondayCall = {
      method: init?.method ?? "GET", url, headers: { ...(init?.headers as Record<string, string>) }, body: JSON.parse(String(init?.body)) as MondayCall["body"]
    };
    calls.push(call);
    return new Response(JSON.stringify(reply(call)), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(update: Record<string, unknown>) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "monday_get_item", arguments: { itemId: ITEM } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "monday_create_update", arguments: { itemId: ITEM, ...update } }] }),
    replyExchange(MODELS.openai, { id: "03", text: String(update.body).length <= 280 ? "Posted the update." : "That change needs a person to approve it." })
  ];
}

test("the agent reads the item, and the approved update reaches monday.com", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns({ body: "Shipped." }) }, () => withMonday(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Posted the update.");
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.method, "POST");
    assert.equal(call.url.pathname, "/v2");
    // monday.com takes the bare token in Authorization.
    assert.equal(call.headers.Authorization, FIXTURE_TOKEN);
    assert.ok(call.headers["API-Version"]);
  }
  assert.deepEqual(calls[1]!.body.variables, { itemId: ITEM, body: "Shipped." });

  const item = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(item.name, "Launch note");
  assert.deepEqual(item.columnValues, [{ id: "status", type: "status", text: "Done" }]);
  assert.equal(item.creator, undefined, "fields outside the projection are not shown to the model");
  const posted = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.equal(posted.id, "777");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: monday_create_update (high) yes",
    "monday_get_item: ok",
    "monday_create_update: ok",
    "answer: Posted the update."
  ]);
});

test("an update that is too long is refused and never reaches monday.com", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns({ body: "x".repeat(400) }) }, () => withMonday(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.body.query.includes("mutation")), [false]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: monday_create_update (high) no",
    "monday_get_item: ok",
    "monday_create_update: refused"
  ]);
});

test("the model is offered the monday.com read and write tools, and no delete", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns({ body: "Shipped." }) }, () => withMonday(() => main(ENV)));
  const offered = requests[0]!.view.tools.filter((name) => name.startsWith("monday_"));
  assert.equal(offered.length, 8);
  assert.ok(!offered.includes("monday_delete_item"));
});

test("without MONDAY_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set MONDAY_TOKEN/);
});
