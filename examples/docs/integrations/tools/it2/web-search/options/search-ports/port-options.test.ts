// The port factories' own options: baseUrl and endpoint move the request, model changes what
// Perplexity is asked, timeoutMs aborts a request that stalls, and a missing credential throws
// when the port is built.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createBraveSearchPort, createWebSearchTool } from "@omega/core";
import { main as noKey } from "./port-options-no-key.ts";
import { startLocalSearchServer } from "./local-search-server.ts";
import { main } from "./port-options.ts";

test("each port option changes the request or its outcome", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines, received } = await noKey();

  assert.deepEqual(lines, [
    "searxng: Test runner | Node.js Documentation <nodejs.org>; Node.js 18 is now available <nodejs.org>",
    "perplexity: nodejs.org <nodejs.org>",
    "duckduckgo: Node.js <en.wikipedia.org>; Test runner | Node.js Documentation <nodejs.org>",
    "brave: failed: The operation was aborted due to timeout",
    "google: createGoogleSearchPort: apiKey and cx are both required (web search is fail-closed)."
  ]);
  assert.deepEqual(
    received.map(({ method, path }) => `${method} ${path}`),
    [
      "GET /search?q=node+test+runner&format=json",
      "POST /perplexity",
      "GET /ddg/?q=node+test+runner&format=json&no_html=1&no_redirect=1&t=omega",
      "POST /ddg-html/",
      "GET /slow?q=node+test+runner&count=2"
    ],
    "baseUrl, endpoint and htmlEndpoint move each request; each port sends one request, with no retry"
  );
  assert.equal(JSON.parse(received[1]!.body).model, "sonar-pro");
  assert.equal(received[3]!.body, "q=node+test+runner&kl=us-en", "the results page is read for the us-en region");
});

test("a port with an empty key throws when it is built, before any request", async () => {
  const server = await startLocalSearchServer();
  try {
    await assert.rejects(main(server.base, {}), /createPerplexitySearchPort: apiKey is required/);
    assert.equal(server.received.length, 0);
  } finally {
    await server.close();
  }
});

test("a port never retries; the tool retries a 429 once, then reports a failed search", async () => {
  const server = await startLocalSearchServer();
  try {
    const port = createBraveSearchPort({ apiKey: "placeholder-key", endpoint: `${server.base}/busy` });
    await assert.rejects(port.search("node test runner"), { message: "Brave search HTTP 429" });
    assert.equal(server.received.length, 1, "the port sent one request");
    const tool = createWebSearchTool(port, { retryDelayMs: 10 });
    const result = await tool.execute({ query: "node test runner" }, {} as never);
    assert.deepEqual(result, { ok: false, error: "web_search failed: Brave search HTTP 429", attempts: 2 });
    assert.equal(server.received.length, 3, "the tool sent two more");
  } finally {
    await server.close();
  }
});
