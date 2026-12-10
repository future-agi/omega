// The Confluence page's example against a fake Confluence API and recorded OpenAI replies: the search and the read
// run unasked, an update runs after approval, any other write is refused before a request is sent, and the loader
// reads the space's pages.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import type { ConfluenceFetch } from "@omega/core";
import { approveTool, main } from "./confluence.ts";

const SITE = "https://docs-example.atlassian.net";
const TOKEN = "docs-example-token";
const EMAIL = "editor@example.test";
const TOOLS = ["confluence_search", "confluence_list_spaces", "confluence_list_pages", "confluence_get_page", "confluence_get_page_children", "confluence_create_page", "confluence_update_page"];
const page = (version: number, body = "<p>Launch is in February.</p>") => ({
  id: "123", title: "Launch plan", spaceId: "456", version: { number: version, createdAt: "2026-11-01T09:00:00.000Z" },
  body: { storage: { representation: "storage", value: body } }, _links: { webui: "/spaces/ENG/pages/123/Launch+plan" }
});

interface Sent { method: string; url: string; authorization: string | undefined; body: unknown }

// A fake Confluence: the search finds the Launch plan page, a read returns it, an update returns version 4.
function fakeConfluence() {
  const sent: Sent[] = [];
  const fetch: ConfluenceFetch = async (url, init) => {
    sent.push({ method: init.method, url, authorization: init.headers.authorization, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const reply = url.includes("/rest/api/search") ? { results: [{ content: { id: "123", type: "page", title: "Launch plan" }, title: "Launch plan", url: "/spaces/ENG/pages/123/Launch+plan", excerpt: "Launch is in February." }], _links: {} }
      : url.includes("/spaces/456/pages") ? { results: [{ id: "123", title: "Launch plan" }], _links: {} }
      : init.method === "PUT" ? page(4, "<p>Launch moved to March.</p>")
      : page(3);
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetch, sent };
}

const search = replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "call_1", name: "confluence_search", arguments: { cql: "type = page AND title ~ \"Launch plan\"" } }] }, { tools: TOOLS });
const read = (id: string) => replyExchange(MODELS.openai, { id, toolCalls: [{ id: "call_2", name: "confluence_get_page", arguments: { pageId: "123" } }] }, { toolResultIncludes: ['"id":"123"'] });

interface Call { id: string; name: string; arguments: Record<string, unknown> }

async function run(t: TestContext, last: Call, answer: string, seen: string, question: string) {
  const said = t.mock.method(console, "log", () => {});
  const confluence = fakeConfluence();
  Object.assign(process.env, { CONFLUENCE_API_TOKEN: TOKEN, CONFLUENCE_EMAIL: EMAIL, CONFLUENCE_SITE_URL: SITE });
  try {
    const { result } = await withReplay({ exchanges: [
      search, read("02"),
      replyExchange(MODELS.openai, { id: "03", toolCalls: [last] }, { toolResultIncludes: ["Launch is in February."] }),
      replyExchange(MODELS.openai, { id: "04", text: answer }, { toolResultIncludes: [seen] })
    ] }, () => main(question, confluence.fetch));
    return { result, sent: confluence.sent, lines: said.mock.calls.map((call) => call.arguments[0]) };
  } finally {
    for (const key of ["CONFLUENCE_API_TOKEN", "CONFLUENCE_EMAIL", "CONFLUENCE_SITE_URL"]) delete process.env[key];
  }
}

test("the search and read run unasked, the update runs once approved, and the loader reads the space", async (t) => {
  const update = { id: "call_3", name: "confluence_update_page", arguments: { pageId: "123", body: "<p>Launch moved to March.</p>", versionNumber: 3 } };
  const { result, sent, lines } = await run(t, update, "I updated the Launch plan page.", '"version":4', "Add a note that the launch moved to March to the Launch plan page.");
  assert.deepEqual(lines, [
    "approval asked: confluence_update_page (high)",
    "confluence_search: done", "confluence_get_page: done", "confluence_update_page: done",
    "answer: I updated the Launch plan page.",
    "loaded: Launch plan (22 characters)"
  ]);
  const put = sent.find((item) => item.method === "PUT")!;
  assert.equal(put.url, `${SITE}/wiki/api/v2/pages/123`);
  assert.deepEqual(put.body, { id: "123", status: "current", title: "Launch plan", body: { representation: "storage", value: "<p>Launch moved to March.</p>" }, version: { number: 4 } });
  const basic = `Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64")}`;
  assert.ok(sent.every((item) => item.authorization === basic));
  assert.ok(!JSON.stringify(result).includes(TOKEN));
});

test("the handler refuses a page create, and nothing is sent for it", async (t) => {
  const create = { id: "call_3", name: "confluence_create_page", arguments: { spaceId: "456", title: "Notes", body: "<p>Notes</p>" } };
  const { sent, lines, result } = await run(t, create, "Only updates are allowed, so I made no new page.", "Only page updates are allowed.", "Make a Notes page.");
  assert.equal(lines[0], "approval asked: confluence_create_page (high)");
  assert.ok(lines.includes("confluence_create_page: Only page updates are allowed."));
  assert.ok(!sent.some((item) => item.method === "POST"));
  assert.deepEqual(result.result.toolResults.map((call) => call.ok), [true, true, false]);
});

test("the example stops before any request when the connection is not set", async () => {
  for (const key of ["CONFLUENCE_API_TOKEN", "CONFLUENCE_EMAIL", "CONFLUENCE_SITE_URL"]) delete process.env[key];
  await assert.rejects(main("Anything."), /Set CONFLUENCE_SITE_URL/);
  assert.equal(typeof approveTool, "function");
});
