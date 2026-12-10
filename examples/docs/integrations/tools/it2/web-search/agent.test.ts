// The web search agent: with a Brave key the tool searches Brave with the key in its header, the
// model reads the results as a tool result and answers; with no key it falls back to DuckDuckGo.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main as modelView } from "./agent-model-view.ts";
import { ANSWER, ENV, QUERY, RECORDED, main as noKey } from "./agent-no-key.ts";
import { main } from "./agent.ts";
import { withSearchBackends } from "./search-backends.ts";

test("with BRAVE_API_KEY, web_search calls Brave and the model answers from its results", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: RECORDED }, () =>
    withSearchBackends(() => main(ENV))
  );
  const { result, searches } = run;

  assert.equal(result.content, ANSWER);
  assert.deepEqual(requests[0]!.view.tools, ["web_search"]);
  assert.equal(searches.length, 1);
  const brave = new URL(searches[0]!.url);
  assert.equal(brave.origin + brave.pathname, "https://api.search.brave.com/res/v1/web/search");
  assert.equal(brave.searchParams.get("q"), QUERY);
  assert.equal(brave.searchParams.get("count"), "2");
  assert.equal(searches[0]!.headers["x-subscription-token"], "<key>");

  const seen = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(seen.ok, true);
  assert.equal(seen.backend, "brave-search");
  assert.deepEqual(seen.results.map((r: { url: string }) => r.url), [
    "https://nodejs.org/api/test.html",
    "https://nodejs.org/en/blog/announcements/v18-release-announce"
  ]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "web_search: brave-search, 2 results",
    `answer: ${ANSWER}`
  ]);
});

test("with no key at all, the same code searches DuckDuckGo: instant answer, then the results page", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: RECORDED }, () => withSearchBackends(() => main({})));
  const { result, searches } = run;

  assert.deepEqual(
    searches.map((s) => `${s.method} ${new URL(s.url).host}`),
    ["GET api.duckduckgo.com", "POST html.duckduckgo.com"]
  );
  const content = result.toolResults[0]!.content as { backend: string; results: { url: string }[] };
  assert.equal(content.backend, "duckduckgo-instant-answer");
  assert.equal(content.results[0]!.url, "https://nodejs.org/api/test.html", "the redirect wrapper is removed");
});

test("the no-key runner prints the search and the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "web_search: brave-search, 2 results",
    `answer: ${ANSWER}`
  ]);
});

test("the model is offered web_search with a query and a count, and reads the results as JSON", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines } = await modelView();
  assert.equal(lines[0], "tool: web_search");
  assert.ok(lines.includes('      "query": {'));
  assert.ok(lines.includes('      "count": {'));
  assert.ok(lines.includes('    "backend": "brave-search",'));
  assert.ok(lines.includes('        "age": "2 days ago"'));
});
