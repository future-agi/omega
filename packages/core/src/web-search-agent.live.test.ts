import { describe, expect, it } from "vitest";

import { runAgent } from "./framework.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./testing/live-matrix.js";
import { createHttpWebFetchPort, createWebFetchTool, createWebSearchTool, type WebSearchResult } from "./web-research.js";
import { resolveDefaultWebSearchPort } from "./web-search-providers.js";

/**
 * A real model uses `web_search` (and may use `web_fetch`) and cites a real result, on every vendor of
 * the live matrix. The search backend is whichever keyed provider the environment names first (Parallel,
 * Brave, Tavily, ...), else keyless DuckDuckGo. The checks are Omega's, not the model's prose:
 * the tool ran and succeeded, and the answer names a link that the search really returned.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai OPENAI_API_KEY=... BRAVE_API_KEY=... \
 *     pnpm --filter @omega/core exec vitest run src/web-search-agent.live.test.ts
 *
 * At most 8 model calls per vendor.
 */

const matrix = await probeLiveModelMatrix({ requireOptIn: true, maxCalls: 8, models: { ollama: process.env.OMEGA_LIVE_MODEL_OLLAMA ?? "qwen2.5:3b" } }) // a 0.5b model cannot drive a tool turn;
console.info(`[web-search-agent.live] ${liveMatrixSummary(matrix)}`);


for (const vendor of matrix) {
  describe.skipIf(!vendor.available)(`web_search by a real model: ${vendor.title}`, () => {
    it("calls web_search and cites a link the search returned", { timeout: 240_000 }, async () => {
      const resolved = resolveDefaultWebSearchPort({ env: process.env });
      const seen: WebSearchResult[] = [];
      const port = {
        id: resolved.port.id,
        async search(query: string, opts?: { count?: number }) {
          const results = await resolved.port.search(query, { count: Math.min(opts?.count ?? 5, 5) });
          seen.push(...results);
          return results;
        }
      };
      const provider = vendor.createModel({ maxCalls: 8 });
      const result = await runAgent(
        {
          name: "Researcher",
          instructions:
            "You answer from the web. ALWAYS call web_search first; never answer from memory. " +
            "Finish with one sentence of answer and, on its own line, the full URL of the one search result you relied on, copied exactly as web_search returned it.",
          model: provider.id,
          // Groq's free tier caps input tokens per minute, so it gets only the search tool.
          tools: vendor.vendor === "groq" ? [createWebSearchTool(port)] : [createWebSearchTool(port), createWebFetchTool(createHttpWebFetchPort())]
        },
        "Which organization maintains the Node.js runtime, and where is its official website?",
        { providers: [provider], maxTurns: 6 }
      );
      const searches = result.toolResults.filter((r) => r.name === "web_search");
      expect(searches.length).toBeGreaterThan(0);
      expect(searches.some((r) => r.ok)).toBe(true);
      expect(seen.length).toBeGreaterThan(0);
      const answer = String(result.content);
      // The exact URL a search returned: a host match alone is what a model answering from memory would write.
      const cited = seen.some((r) => answer.includes(r.url));
      expect(cited, `answer cites none of: ${seen.map((r) => r.url).join(", ")}\nanswer: ${answer}`).toBe(true);
      console.info(`[web-search-agent.live] ${vendor.vendor} via ${resolved.providerId}: ${searches.length} search(es), ${seen.length} result(s)`);
    });
  });
}
