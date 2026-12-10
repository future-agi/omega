// The Miro agent: the model lists the sticky notes on a board, asks for a summary note, approveTool
// approves it, and the note reaches Miro with the token in its header. Miro's answers are served by a
// stand-in fetch in Miro's own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./miro.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "fixture-miro-token";
const ENV = { MIRO_ACCESS_TOKEN: FIXTURE_TOKEN };
const BOARD = "uXjVN1=";

interface MiroCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const MIRO_REPLIES: Record<string, unknown> = {
  [`GET /v2/boards/${encodeURIComponent(BOARD)}/items`]: {
    data: [
      { id: "1001", type: "sticky_note", data: { content: "Ship the beta" }, position: { x: 0, y: 0 }, createdBy: { id: "9" } },
      { id: "1002", type: "sticky_note", data: { content: "Fix login" }, position: { x: 200, y: 0 }, createdBy: { id: "9" } }
    ],
    total: 2
  },
  [`POST /v2/boards/${encodeURIComponent(BOARD)}/sticky_notes`]: {
    id: "1003", type: "sticky_note", data: { content: "Summary: ship the beta, fix login" }, position: { x: 0, y: 300 }
  }
};

/** Answer requests to api.miro.com from MIRO_REPLIES for the length of `run`; pass the rest on. */
async function withMiro<T>(run: () => Promise<T>): Promise<{ result: T; calls: MiroCall[] }> {
  const calls: MiroCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.miro.com") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    const method = init?.method ?? "GET";
    calls.push({ method, url, headers, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const reply = MIRO_REPLIES[`${method} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ code: "3.1004", message: "not found", status: 404 }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(tool: string, args: Record<string, unknown>) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "miro_list_items", arguments: { boardId: BOARD, type: "sticky_note" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: tool, arguments: args }] }),
    replyExchange(MODELS.openai, { id: "03", text: tool === "miro_create_sticky_note" ? "Added the summary note 1003." : "The change needs a person to approve it." })
  ];
}

test("the agent reads the notes, and the approved summary note reaches Miro", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const exchanges = turns("miro_create_sticky_note", { boardId: BOARD, content: "Summary: ship the beta, fix login" });
  const { result: run, requests } = await withReplay({ exchanges }, () => withMiro(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Added the summary note 1003.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [
    `GET /v2/boards/${encodeURIComponent(BOARD)}/items`,
    `POST /v2/boards/${encodeURIComponent(BOARD)}/sticky_notes`
  ]);
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.equal(calls[0]!.url.searchParams.get("type"), "sticky_note");
  assert.deepEqual(calls[1]!.body, { data: { content: "Summary: ship the beta, fix login" } });

  const items = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.deepEqual(items.items.map((item: { id: string }) => item.id), ["1001", "1002"]);
  assert.equal(items.items[0].createdBy, undefined, "vendor metadata is not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: miro_create_sticky_note (high) yes",
    "miro_list_items: ok",
    "miro_create_sticky_note: ok",
    "answer: Added the summary note 1003."
  ]);
});

test("the model is not offered the delete tool, and a card is refused before any request", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const exchanges = turns("miro_create_card", { boardId: BOARD, title: "Follow up" });
  const { result: run, requests } = await withReplay({ exchanges }, () => withMiro(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  const offered = requests[0]!.view.tools.filter((name) => name.startsWith("miro_"));
  assert.equal(offered.length, 6);
  assert.ok(!offered.includes("miro_delete_item"));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: miro_create_card (high) no",
    "miro_list_items: ok",
    "miro_create_card: refused"
  ]);
});

test("without MIRO_ACCESS_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set MIRO_ACCESS_TOKEN/);
});
