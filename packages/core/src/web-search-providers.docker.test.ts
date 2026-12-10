import { describe, expect, it } from "vitest";

import type { ToolExecutionContext } from "./types.js";
import { createDefaultWebSearchTool, createSearxngSearchPort, resolveSearchProvider } from "./web-search-providers.js";

/**
 * SearXNG against a REAL self-hosted server. The recorded test in `web-search-providers.test.ts`
 * pins the request; this one shows a real SearXNG answers it and that the tool reads the answer.
 * Reachability-gated like the memory stores' docker suites: with no server it SKIPS by name.
 *
 *   docker create --name omega-searxng -m 512m -p 61080:8080 searxng/searxng:2026.10.4-d48c4b555
 *   docker cp examples/docs/integrations/tools/it2/web-search/live/searxng/settings.yml omega-searxng:/etc/searxng/settings.yml
 *   docker start omega-searxng
 *   pnpm --filter @omega/core exec vitest run src/web-search-providers.docker.test.ts
 *
 * The settings file turns on `format=json`, which the stock image refuses with HTTP 403. SearXNG
 * asks public engines in turn, so the result list varies; the assertions are about shape and about
 * Omega's handling, never about which pages came back.
 */

const SEARXNG_URL = process.env.OMEGA_TEST_SEARXNG_URL ?? "http://127.0.0.1:61080";

async function reachable(): Promise<boolean> {
  try {
    const res = await fetch(`${SEARXNG_URL}/healthz`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}
const live = await reachable();

describe.skipIf(!live)("SearXNG (real self-hosted server)", () => {
  it("the port asks for JSON and maps real results to title, url and snippet", async () => {
    const port = createSearxngSearchPort({ baseUrl: `${SEARXNG_URL}/` });
    const results = await port.search("node test runner", { count: 3 });
    expect(results.length).toBeGreaterThan(0);
    expect(results.length).toBeLessThanOrEqual(3);
    for (const result of results) {
      expect(result.title.length).toBeGreaterThan(0);
      expect(result.url).toMatch(/^https?:\/\//);
      expect(typeof result.snippet).toBe("string");
    }
  }, 30_000);

  it("is chosen by name from the environment and the web_search tool returns its results", async () => {
    const env = { OMEGA_SEARCH_PROVIDER: "searxng", SEARXNG_URL };
    const resolved = resolveSearchProvider({ env });
    expect(resolved.providerId).toBe("searxng");
    expect(resolved.fallback).not.toBe(true);

    const tool = createDefaultWebSearchTool({ env });
    // The search tool reads nothing from the run context; an empty one stands in for it.
    const output = (await tool.execute({ query: "typescript", count: 2 }, {} as ToolExecutionContext)) as {
      ok: boolean;
      backend: string;
      results: { url: string }[];
    };
    expect(output.ok).toBe(true);
    expect(output.backend).toBe("searxng-search");
    expect(output.results.length).toBeGreaterThan(0);
  }, 30_000);

  it("a non-2xx answer fails closed with the HTTP status, never as an empty result list", async () => {
    // The stock image refuses format=json with 403; here the same server is asked for a path that
    // does not exist, so the port sees a 404 from a real SearXNG.
    const port = createSearxngSearchPort({ baseUrl: `${SEARXNG_URL}/no-such-prefix` });
    await expect(port.search("anything")).rejects.toThrow(/SearXNG search HTTP 404/);
  }, 30_000);
});
