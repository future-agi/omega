// The address of an OpenAI-compatible server as every request of Omega's reads it: one concern. The check of a key and the run
// that uses it ask the same server at the same path, whatever end the address was given with.

/**
 * Normalize an OpenAI-compatible base URL so appending `/responses` or `/chat/completions` yields
 * a clean endpoint URL (handles trailing slashes or callers that already appended an endpoint path).
 */
export function normalizeOpenAIBaseUrl(baseUrl: string): string {
  const base = withoutTrailingSlashes(baseUrl.trim());
  const endpoint = ["/chat/completions", "/responses"].find((end) => base.endsWith(end));
  if (endpoint === undefined) return base;
  const rest = withoutTrailingSlashes(base.slice(0, -endpoint.length));
  // Nothing but the scheme left: it was no endpoint but the host, as in `http://responses`. The host is never taken off.
  return /^(?:[a-z][a-z0-9+.-]*:)?$/iu.test(rest) ? base : rest;
}

/** `text` without its trailing `/` characters, found in one linear scan rather than a backtracking regular expression. */
function withoutTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 47) end -= 1;
  return text.slice(0, end);
}
