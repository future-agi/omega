// env picks the provider from keys, preferred pins one (falling back when its key is missing), and
// fetchImpl receives every request the port sends.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDefaultWebSearchTool, type ToolExecutionContext } from "@omega/core";
import { withSearchBackends } from "../../search-backends.ts";
import { ENV, main as noKey } from "./env-preferred-fetch-no-key.ts";
import { main as example } from "./env-preferred-fetch.ts";

test("env, preferred and fetchImpl each change what the web search tool does", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, searches } = await noKey();
  const { choices, hosts, lines } = result;

  assert.deepEqual(
    Object.values(choices).map((c) => c.providerId),
    ["brave", "tavily", "duckduckgo", "brave"]
  );
  assert.match(choices.pinnedNoKey.note, /set TAVILY_API_KEY/);
  assert.deepEqual(hosts, ["api.search.brave.com"], "only the proxied port used fetchImpl");
  assert.deepEqual(
    searches.map((s) => new URL(s.url).host),
    ["api.search.brave.com", "api.tavily.com", "api.duckduckgo.com", "html.duckduckgo.com", "api.search.brave.com"]
  );
  assert.equal(lines.at(-1), "fetchImpl saw: api.search.brave.com");
});

test("with no keys at all, every choice falls back to DuckDuckGo", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withSearchBackends(() => example({}));
  assert.deepEqual(
    Object.values(result.choices).map((c) => c.providerId),
    ["duckduckgo", "duckduckgo", "duckduckgo", "duckduckgo"]
  );
  assert.deepEqual(result.hosts, ["api.duckduckgo.com", "html.duckduckgo.com"], "fetchImpl also serves the fallback");
});

test("createDefaultWebSearchTool takes the same options and wraps the same choice", async () => {
  const { result } = await withSearchBackends(() =>
    Promise.resolve(createDefaultWebSearchTool({ env: ENV, preferred: "tavily" }).execute({ query: "node" }, {} as ToolExecutionContext))
  );
  assert.equal((result as { backend: string }).backend, "tavily-search");
});
