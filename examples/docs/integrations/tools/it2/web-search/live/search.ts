// One real search with a keyless provider: DuckDuckGo when nothing is set, or your own SearXNG
// server when OMEGA_SEARCH_PROVIDER=searxng and SEARXNG_URL are set. The port is the one the
// web_search tool wraps, so what it returns here is what the model would read.
import { resolveDefaultWebSearchPort, type SearchFetch } from "@omega/core";

export const QUERY = "node test runner stable version";

export async function main(env: Record<string, string | undefined> = process.env, fetchImpl?: SearchFetch) {
  const { port, providerId, note } = resolveDefaultWebSearchPort({ env, ...(fetchImpl ? { fetchImpl } : {}) }); // (1)
  const results = await port.search(QUERY, { count: 3 }); // (2)

  const lines = [`${providerId} (${port.id}): ${results.length} results`, note]; // (3)
  for (const r of results) lines.push(`- ${r.title}`, `  ${r.url}`);
  for (const line of lines) console.log(line);
  return { providerId, note, results, lines };
}

if (process.argv[1] === import.meta.filename) await main();
