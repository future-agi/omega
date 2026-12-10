/**
 * web-search-providers — thin re-export shim.
 *
 * The keyless-by-default web-search PROVIDER LAYER (DuckDuckGo/Google/Tavily/SearXNG/Perplexity adapters +
 * the always-yields-a-working-port resolver) now lives in `@omega/core` next to the seam it composes
 * (`web-research.ts`), so BOTH the CLI chat and the server workspace agent consume ONE implementation
 * (clean fan-in on core rather than the server reaching into the CLI app). This file preserves the CLI's
 * historical import path (`./web-search-providers.js`) by re-exporting the moved surface verbatim.
 */
export {
  createDuckDuckGoSearchPort,
  createGoogleSearchPort,
  createTavilySearchPort,
  createSearxngSearchPort,
  createPerplexitySearchPort,
  SEARCH_PROVIDERS,
  DEFAULT_SEARCH_PROVIDER_ID,
  SEARCH_PROVIDER_AUTO_ORDER,
  firstKeyedSearchProvider,
  searchProviderById,
  resolveSearchProvider,
  createDefaultWebSearchTool,
  resolveDefaultWebSearchPort,
  type SearchFetch,
  type SearchProviderEntry,
  type KeyedSearchProvider,
  type ResolvedSearchProvider
} from "@omega/core";
