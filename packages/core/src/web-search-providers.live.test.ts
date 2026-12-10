import { describe, expect, it } from "vitest";

import { createDuckDuckGoSearchPort, SEARCH_PROVIDERS } from "./web-search-providers.js";
import { createHttpWebFetchPort } from "./web-research.js";

/**
 * LIVE SMOKES for the web search providers: one real query per provider, against the real service.
 * The recorded-response tests in `web-search-providers.test.ts` pin each request shape; only this
 * file can show that the service still answers in the shape the parser reads.
 *
 * Every suite SKIPS, by name, unless it is asked for, so a CI run with no network and no key is an
 * honest "not measured", never a fake green:
 *
 *   # DuckDuckGo needs no key, only the network and an explicit opt-in:
 *   OMEGA_LIVE_WEB=1 pnpm --filter @omega/core exec vitest run src/web-search-providers.live.test.ts
 *
 * The same flag runs one real `web_fetch` page read (`createHttpWebFetchPort`, the default page
 * reader, with its public-address check on) of https://example.com/.
 *
 *   # Each keyed provider also runs when its key is set (any of the provider's variables):
 *   OMEGA_LIVE_WEB=1 TAVILY_API_KEY=... pnpm --filter @omega/core exec vitest run src/web-search-providers.live.test.ts
 *
 * SearXNG is self-hosted, so it has its own suite against a real server in Docker:
 * `web-search-providers.docker.test.ts`.
 *
 * DuckDuckGo's HTML results page sometimes answers a busy network with a challenge page instead
 * of results. The port then returns what the Instant Answer API had. The DuckDuckGo smoke asserts
 * the shape of what came back and that the port reached the service; it asks a query whose
 * Instant Answer is stable (an encyclopedia topic) so at least one result is expected.
 */

const LIVE = process.env.OMEGA_LIVE_WEB === "1";
const QUERY = "Node.js";

function expectResultShape(results: readonly { title: string; url: string; snippet: string }[]): void {
  expect(results.length).toBeGreaterThan(0);
  for (const result of results) {
    expect(typeof result.title).toBe("string");
    expect(result.url).toMatch(/^https?:\/\//);
    expect(typeof result.snippet).toBe("string");
  }
}

describe.skipIf(!LIVE)("DuckDuckGo, keyless (real service)", () => {
  it("answers one real query with results that carry a title, an http(s) url and a snippet", async () => {
    const port = createDuckDuckGoSearchPort();
    const results = await port.search(QUERY, { count: 3 });
    expectResultShape(results);
    expect(results.length).toBeLessThanOrEqual(3);
    expect(results.some((r) => /node/i.test(`${r.title} ${r.snippet} ${r.url}`))).toBe(true);
  }, 30_000);

  it("tops a research-style query up from the HTML results page with real ranked links", async () => {
    // The Instant Answer API has nothing for this query, so every result comes from the HTML page.
    const hosts: string[] = [];
    const port = createDuckDuckGoSearchPort({
      fetchImpl: async (url, init) => {
        hosts.push(new URL(url).host);
        return fetch(url, init);
      }
    });
    const results = await port.search("node test runner stable version", { count: 3 });
    expect(hosts).toEqual(["api.duckduckgo.com", "html.duckduckgo.com"]);
    expectResultShape(results);
    expect(results.every((r) => !r.url.includes("duckduckgo.com/l/"))).toBe(true);
  }, 30_000);
});

describe.skipIf(!LIVE)("web_fetch page reader (real public page)", () => {
  it("reads https://example.com/ as text through the public-address check", async () => {
    const page = await createHttpWebFetchPort().fetchPage("https://example.com/", { maxChars: 2_000 });
    expect(page.title).toMatch(/Example Domain/);
    expect(page.text).toMatch(/documentation examples/i);
    expect(page.truncated).toBe(false);
  }, 30_000);
});

/** The keyed providers: each one's variables come from the provider table itself. */
const KEYED = SEARCH_PROVIDERS.filter((entry) => entry.id !== "duckduckgo" && entry.id !== "searxng");

for (const entry of KEYED) {
  const hasKey = entry.keyEnvVars.every((name) => (process.env[name] ?? "").trim().length > 0) ||
    (entry.id !== "google" && entry.keyEnvVars.some((name) => (process.env[name] ?? "").trim().length > 0));
  describe.skipIf(!LIVE || !hasKey)(`${entry.label} (real service, key from ${entry.keyEnvVars.join(" / ")})`, () => {
    it("answers one real query with well-formed results", async () => {
      const port = entry.createPort({ env: process.env });
      expect(port, `${entry.id} built no port from its key`).not.toBeNull();
      const results = await port!.search(QUERY, { count: 3 });
      expectResultShape(results);
      expect(results.length).toBeLessThanOrEqual(3);
    }, 60_000);
  });
}
