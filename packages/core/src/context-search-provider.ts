/**
 * Context.dev search provider for `web_search`.
 *
 * Endpoint: POST https://api.context.dev/v1/search
 */
import { webRequestSignal, WEB_REQUEST_TIMEOUT_MS, type WebSearchPort, type WebSearchResult } from "./web-research.js";
import { linkedResults } from "./web-search-results.js";

type ContextFetch = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

const CONTEXT_SEARCH_ENDPOINT = "https://api.context.dev/v1/search";
const MAX_QUERY_CHARS = 500;
const MAX_LIMIT = 100;

export function createContextSearchPort(options: {
  readonly apiKey: string;
  readonly fetchImpl?: ContextFetch;
  readonly endpoint?: string;
  readonly timeoutMs?: number;
}): WebSearchPort {
  const apiKey = options.apiKey.trim();
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as ContextFetch);
  const endpoint = options.endpoint ?? CONTEXT_SEARCH_ENDPOINT;
  const timeoutMs = options.timeoutMs ?? WEB_REQUEST_TIMEOUT_MS;

  return {
    id: "context",
    async search(query, opts) {
      const trimmed = query.trim();
      if (trimmed.length === 0) return [];
      const maxResults = Math.min(Math.max(Math.trunc(opts?.count ?? 5), 1), MAX_LIMIT);

      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query: trimmed.slice(0, MAX_QUERY_CHARS),
          index: { id: "web" },
          limit: maxResults,
        }),
        signal: webRequestSignal(timeoutMs),
      });

      if (!response.ok) {
        throw new Error(`Context.dev search HTTP ${String(response.status)}`);
      }

      const payload = (await response.json()) as { readonly results?: readonly unknown[] } | null;
      const rawResults = Array.isArray(payload?.results) ? payload.results : [];
      const mapped: WebSearchResult[] = [];
      for (const entry of rawResults) {
        if (!entry || typeof entry !== "object") continue;
        const record = entry as Record<string, unknown>;
        const url = typeof record.url === "string" ? record.url.trim() : "";
        if (!url) continue;
        const title = typeof record.title === "string" ? record.title : url;
        const description = typeof record.description === "string" ? record.description : "";
        mapped.push({
          title,
          url,
          snippet: description,
        });
      }
      return linkedResults(mapped).slice(0, maxResults);
    },
  };
}
