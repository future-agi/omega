/**
 * Whether `value` can be sent as one whole URL path segment. `encodeURIComponent` leaves "." and ".."
 * unchanged and the URL parser then drops them, so the request would go to a parent route; an empty
 * value does the same.
 */
import { regExpTest } from "./own-fields.js";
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

/** A region that becomes a part of a provider's host: letters, digits and hyphens only, so it never names another host. */
export function hostRegion(region: string, what: string): string {
  const name = String(region).replace(/[\t\n\r]/g, ""); // as in vertexPath
  if (!regExpTest(/^[a-z0-9-]{1,63}$/iu, name)) {
    throw new TypeError(`${what} must be the name of a region: letters, digits and hyphens only.`);
  }
  return name;
}
