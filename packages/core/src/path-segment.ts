/**
 * Whether `value` can be sent as one whole URL path segment. `encodeURIComponent` leaves "." and ".."
 * unchanged and the URL parser then drops them, so the request would go to a parent route; an empty
 * value does the same.
 */
export function isPathSegment(value: string): boolean {
  return value !== "" && value !== "." && value !== "..";
}

/** `value` as one encoded URL path segment. Throws a `TypeError` naming `label` when it is empty, "." or "..". */
export function pathSegment(value: string, label: string): string {
  if (!isPathSegment(value))
    throw new TypeError(
      `${label} must not be empty, "." or "..": it is sent as one URL path segment.`,
    );
  return encodeURIComponent(value);
}

/**
 * `projects/<project>/locations/<location>` for a Vertex AI URL, each one path segment. A domain-scoped project id
 * keeps its ":" (`example.com:my-project`). Tabs and line breaks are dropped first, as a URL parser drops them: a value
 * read from a file often ends in one.
 */
export function vertexPath(project: string, location: string): string {
  // `String`: a project read from an unset variable is undefined, and creating a provider must not fail on it; its call does.
  const [projectId, place] = [project, location].map((value) =>
    String(value).replace(/[\t\n\r]/g, ""),
  ) as [string, string];
  return `projects/${pathSegment(projectId, "project").replaceAll("%3A", ":")}/locations/${pathSegment(place, "location")}`;
}

// Declared last so the lines above keep their numbers (docs cite them).

/**
 * `text` without the `/` characters at its end, as `text.replace(/\/+$/, "")` gives it, in time linear in its length:
 * that pattern backtracks on a long run of slashes that does not reach the end.
 */
export function withoutTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 47) end -= 1;
  return text.slice(0, end);
}

/**
 * `text` without the runs of `char` (one UTF-16 code unit) at its start and its end, as `text.replace(/^c+|c+$/g, "")`
 * gives it for that character (all of `text` when it holds nothing else), in time linear in its length: that pattern
 * backtracks on a long run of the character that does not reach the end.
 */
export function withoutEdgeRuns(text: string, char: string): string {
  const code = char.charCodeAt(0);
  let start = 0;
  while (start < text.length && text.charCodeAt(start) === code) start += 1;
  let end = text.length;
  while (end > start && text.charCodeAt(end - 1) === code) end -= 1;
  return text.slice(start, end);
}
