import type { WebSearchResult } from "./web-research.js";

/**
 * The result objects in a provider's reply. A missing or null list is a real empty answer. A list slot
 * that holds something else (a string, an object, a number: `{ results: "rate limited" }`) is a
 * malformed reply and throws, so web_search reports the failure instead of telling the model that
 * nothing exists.
 */
export function resultRecords(value: unknown, provider: string): Array<Record<string, unknown>> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${provider} search returned a malformed reply`);
  return value.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null && !Array.isArray(entry));
}

/**
 * The first `count` results that carry a link. A result with no link cannot be cited or fetched, so it
 * is dropped before the count applies (a provider's blank entry never uses up a slot).
 */
export function linkedResults(results: readonly WebSearchResult[], count: number): WebSearchResult[] {
  return results.filter((result) => result.url.trim().length > 0).slice(0, count);
}
