// The Webflow agent: the model drafts a CMS item and publishes it, approveTool approves both writes for
// the blog collection, and each reaches Webflow with the token in its header. A write to another
// collection is refused before any request leaves. Webflow's answers are served by a stand-in fetch in
// Webflow's own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./webflow.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "webflow-fixture-not-a-token";
const ENV = { WEBFLOW_API_TOKEN: FIXTURE_TOKEN };
const COLLECTION = "6501a0c4e1";

interface WebflowCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const WEBFLOW_REPLIES: Record<string, unknown> = {
  [`POST /v2/collections/${COLLECTION}/items`]: {
    id: "7001", isDraft: true, isArchived: false, cmsLocaleId: "loc1", fieldData: { name: "Release notes", slug: "release-notes" }
  },
  [`POST /v2/collections/${COLLECTION}/items/publish`]: { publishedItemIds: ["7001"] }
};

/** Answer requests to api.webflow.com from WEBFLOW_REPLIES for the length of `run`; pass the rest on. */
async function withWebflow<T>(run: () => Promise<T>): Promise<{ result: T; calls: WebflowCall[] }> {
  const calls: WebflowCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.webflow.com") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    calls.push({ method: init?.method ?? "GET", url, headers, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const reply = WEBFLOW_REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ code: "not_found" }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(collectionId: string) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "webflow_create_item", arguments: { collectionId, fieldData: { name: "Release notes", slug: "release-notes" } } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "webflow_publish_items", arguments: { collectionId, itemIds: ["7001"] } }] }),
    replyExchange(MODELS.openai, { id: "03", text: collectionId === COLLECTION ? "Drafted item 7001 and published it." : "A person needs to approve writes to that collection." })
  ];
}

test("the agent drafts the item, and the approved publish reaches Webflow", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns(COLLECTION) }, () => withWebflow(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Drafted item 7001 and published it.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [
    `POST /v2/collections/${COLLECTION}/items`,
    `POST /v2/collections/${COLLECTION}/items/publish`
  ]);
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.deepEqual(calls[0]!.body, { isDraft: true, fieldData: { name: "Release notes", slug: "release-notes" } });
  assert.deepEqual(calls[1]!.body, { itemIds: ["7001"] });

  const draft = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(draft.id, "7001");
  assert.equal(draft.isDraft, true);
  assert.equal(draft.cmsLocaleId, undefined, "vendor metadata is not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: webflow_create_item (high) yes",
    "approval: webflow_publish_items (critical) yes",
    "webflow_create_item: ok",
    "webflow_publish_items: ok",
    "answer: Drafted item 7001 and published it."
  ]);
});

test("a write to another collection is refused and never reaches Webflow", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("other-collection") }, () => withWebflow(() => main(ENV)));

  assert.deepEqual(run.calls, []);
  assert.equal(run.result.toolResults[0]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 2), [
    "approval: webflow_create_item (high) no",
    "approval: webflow_publish_items (critical) no"
  ]);
});

test("the model is offered the Webflow tools, without delete", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns(COLLECTION) }, () => withWebflow(() => main(ENV)));
  const names = requests[0]!.view.tools.filter((name) => name.startsWith("webflow_"));
  assert.equal(names.length, 7);
  assert.ok(!names.includes("webflow_delete_item"));
});

test("without WEBFLOW_API_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set WEBFLOW_API_TOKEN/);
});

test("the example imports the Webflow tools from @omega/core", () => {
  const source = readFileSync(new URL("./webflow.ts", import.meta.url), "utf8");
  assert.ok(source.includes('import { createWebflowTools, runAgent } from "@omega/core";'));
  assert.ok(!source.includes("packages/core/dist"), "no repo-internal import path");
});
