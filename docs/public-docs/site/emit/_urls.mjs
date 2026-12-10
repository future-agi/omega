/**
 * @module emit/_urls
 *
 * URLs the machine-readable outputs write (Markdown twins, llms.txt, the sitemap, the
 * feed, redirect stubs, head tags). A helper the emitters share; the leading `_` keeps
 * it out of the emitter registry.
 *
 * Three kinds of `--base-url`:
 *   - absolute (`https://docs.example.com/omega`): every URL is absolute, so a twin or
 *     llms-full.txt still works once copied out of the site, and the sitemap, canonical
 *     links and og tags (which must be absolute) are written;
 *   - root-relative (`/omega`): URLs start with it;
 *   - empty (the default): URLs are relative to the file that holds them, so the site
 *     works from `file://` and under any path. Nothing that needs an absolute URL is written.
 */

import path from "node:path";

/** `--base-url` names a scheme and host, so absolute URLs can be written. */
export function isAbsoluteBase(baseUrl) {
  return /^https?:\/\/[^/]/i.test(baseUrl ?? "");
}

/** A `/`-separated path with each segment percent-encoded (the same as links.mjs). */
export function encodePath(relative) {
  return relative.split("/").map(encodeURIComponent).join("/");
}

/**
 * The URL of `target` (a path from the site root, such as `guides/agents.md`) as written
 * in the file at `fromPath` (also from the site root, such as `guides/tools.md` or `llms.txt`).
 */
export function siteHref(fromPath, target, baseUrl = "") {
  if (baseUrl) return `${baseUrl}/${encodePath(target)}`;
  return encodePath(path.posix.relative(path.posix.dirname(fromPath), target) || path.posix.basename(target));
}

/** The absolute URL of `target` (from the site root), or null when `--base-url` is not absolute. */
export function absoluteUrl(target, baseUrl = "") {
  return isAbsoluteBase(baseUrl) ? `${baseUrl}/${encodePath(target)}` : null;
}

const XML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

/** Text or attribute content for XML (the sitemap and the Atom feed). */
export function escapeXml(value) {
  return String(value).replace(/[&<>"']/g, (char) => XML_ESCAPES[char]);
}
