// The Notion page's example against a fake Notion API and recorded OpenAI replies: the search runs
// unasked, a new page runs after approval, and any other write is refused before a request is sent.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import type { NotionFetch } from "@omega/core";
import { approveTool, main } from "./notion.ts";

const PAGE = "11111111-2222-3333-4444-555555555555";
const NEW_PAGE = "66666666-7777-8888-9999-000000000000";
const TOKEN = "docs-example-token";
const text = (content: string) => ({ type: "text", text: { content }, plain_text: content });
const page = (id: string, title: string) => ({
  object: "page", id, url: `https://www.notion.so/${id.replaceAll("-", "")}`, last_edited_time: "2026-11-01T09:00:00.000Z",
  properties: { title: { type: "title", title: [text(title)] } }
});

interface Sent { method: string; url: string; authorization: string | undefined; body: unknown }

// A fake Notion API: the search finds the Launch plan page, and a create returns the new page.
function fakeNotion() {
  const sent: Sent[] = [];
  const fetch: NotionFetch = async (url, init) => {
    sent.push({ method: init.method, url, authorization: init.headers.authorization, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const reply = url.endsWith("/search")
      ? { object: "list", results: [page(PAGE, "Launch plan")], next_cursor: null, has_more: false }
      : page(NEW_PAGE, "Launch notes");
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, sent };
}

const search = replyExchange(
  MODELS.openai,
  { id: "01", toolCalls: [{ id: "call_1", name: "notion_search", arguments: { query: "Launch plan", filter: "page" } }] },
  { tools: ["notion_search", "notion_get_page", "notion_query_database", "notion_create_page", "notion_append_blocks", "notion_update_page"] }
);

interface Call { id: string; name: string; arguments: Record<string, unknown> }

async function run(t: TestContext, second: Call, answer: string, seen: string, question: string) {
  const said = t.mock.method(console, "log", () => {});
  const notion = fakeNotion();
  process.env.NOTION_TOKEN = TOKEN;
  try {
    const { result } = await withReplay({ exchanges: [
      search,
      replyExchange(MODELS.openai, { id: "02", toolCalls: [second] }, { toolResultIncludes: [`"id":"${PAGE}"`] }),
      replyExchange(MODELS.openai, { id: "03", text: answer }, { toolResultIncludes: [seen] })
    ] }, () => main(question, notion.fetch));
    return { result, sent: notion.sent, lines: said.mock.calls.map((call) => call.arguments[0]) };
  } finally {
    delete process.env.NOTION_TOKEN;
  }
}

test("the search runs unasked, and the new page runs once the handler approves it", async (t) => {
  const create = { id: "call_2", name: "notion_create_page", arguments: { parent_page_id: PAGE, title: "Launch notes" } };
  const { result, sent, lines } = await run(t, create, "I added Launch notes under Launch plan.", `"id":"${NEW_PAGE}"`,
    "Add a page called Launch notes under the Launch plan page.");
  assert.deepEqual(lines, [
    "approval asked: notion_create_page (high)",
    "notion_search: done",
    "notion_create_page: done",
    "answer: I added Launch notes under Launch plan."
  ]);
  assert.deepEqual(sent.map((item) => [item.method, item.url]), [
    ["POST", "https://api.notion.com/v1/search"],
    ["POST", "https://api.notion.com/v1/pages"]
  ]);
  assert.deepEqual(sent[1]!.body, {
    parent: { page_id: PAGE }, properties: { title: { title: [{ type: "text", text: { content: "Launch notes" } }] } }
  });
  assert.ok(sent.every((item) => item.authorization === `Bearer ${TOKEN}`));
  assert.ok(!JSON.stringify(result).includes(TOKEN));
});

test("the handler refuses any other write, and nothing is sent for it", async (t) => {
  const update = { id: "call_2", name: "notion_update_page", arguments: { page_id: PAGE, properties: { Status: { status: { name: "Done" } } } } };
  const { result, sent, lines } = await run(t, update, "Only new pages are allowed, so I left the page as it is.",
    "Only new pages are allowed.", "Mark the Launch plan page as done.");
  assert.deepEqual(lines, [
    "approval asked: notion_update_page (high)",
    "notion_search: done",
    "notion_update_page: Only new pages are allowed.",
    "answer: Only new pages are allowed, so I left the page as it is."
  ]);
  assert.deepEqual(sent.map((item) => item.url), ["https://api.notion.com/v1/search"]);
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok]), [["notion_search", true], ["notion_update_page", false]]);
});

test("the example stops before any request when NOTION_TOKEN is not set", async () => {
  delete process.env.NOTION_TOKEN;
  await assert.rejects(main("Anything."), /Set NOTION_TOKEN/);
  assert.equal(typeof approveTool, "function");
});
