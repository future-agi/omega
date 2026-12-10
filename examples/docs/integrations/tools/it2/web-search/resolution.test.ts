// Provider resolution: an explicit `preferred`, then OMEGA_SEARCH_PROVIDER, then the first provider in
// SEARCH_PROVIDER_AUTO_ORDER whose key is set; a provider that cannot be built falls back to keyless
// DuckDuckGo. Google and SearXNG are used only when named.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDefaultWebSearchTool, type JsonObject, type ToolExecutionContext } from "@omega/core";
import { PLACEHOLDER_KEYS, withSearchBackends } from "./search-backends.ts";
import { CASES, main } from "./resolution.ts";

test("each environment resolves to the provider the page states", async (t) => {
  t.mock.method(console, "log", () => {});
  const lines = await main();
  const chosen = lines.filter((_, i) => i % 2 === 1).map((line) => line.split(" ")[3]);
  assert.deepEqual(chosen, [
    "duckduckgo", "brave", "tavily", "exa", "brave", "parallel", "duckduckgo",
    "google", "duckduckgo", "tavily", "duckduckgo", "searxng", "duckduckgo", "exa"
  ]);
  assert.equal(lines.length, CASES.length * 2);
  assert.match(lines[5]!, /using Tavily Search \(from TAVILY_API_KEY\)/, "a key alone selects its provider");
  assert.match(lines[13]!, /set OMEGA_BRAVE_API_KEY for Brave Search/, "Google is never picked from its key");
  assert.match(lines[17]!, /set GOOGLE_SEARCH_CX for Google Programmable Search/, "the hint names the missing variable");
  assert.match(lines[21]!, /set EXA_API_KEY for Exa Search/, "a named provider without its key does not fall through to Tavily");
  assert.match(lines[25]!, /unknown search provider "bing"/);
});

test("createDefaultWebSearchTool always returns web_search, whichever provider it resolves", async () => {
  const context = {} as ToolExecutionContext;
  const input: JsonObject = { query: "node test runner", count: 2 };
  const { result } = await withSearchBackends(async () => {
    const keyless = await createDefaultWebSearchTool({ env: {} }).execute(input, context);
    const google = await createDefaultWebSearchTool({ env: { ...PLACEHOLDER_KEYS, OMEGA_SEARCH_PROVIDER: "google" } }).execute(input, context);
    return { keyless, google };
  });
  assert.equal((result.keyless as { backend: string }).backend, "duckduckgo-instant-answer");
  assert.equal((result.google as { backend: string }).backend, "google-programmable-search");
  assert.equal(createDefaultWebSearchTool({ env: {} }).name, "web_search");
});
