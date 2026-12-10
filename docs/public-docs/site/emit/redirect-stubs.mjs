/**
 * @module emit/redirect-stubs
 *
 * A static stub at `<old slug>.html` for every entry of redirects.mjs (the build option
 * `redirects` replaces that map, for tests). Static hosts cannot send a 301, so each stub:
 *
 *   - runs two lines of inline JS that read the old URL's `#fragment` and `location.replace`
 *     to where it went: the entry's per-anchor map first, otherwise the new page with the
 *     same fragment (or with the entry's own `#anchor` when there is no fragment);
 *   - falls back to `<meta http-equiv="refresh">` inside `<noscript>` (outside it, the
 *     refresh could fire after the script's navigation and drop the fragment), and a link;
 *   - names the new page as canonical and is `noindex`.
 *
 * It runs first (order 5) and checks every entry before writing anything, so a bad entry
 * fails the build while the output directory is still empty (and so still reusable).
 */

import { pageUrl } from "../links.mjs";
import { escapeHtml } from "../lib/html.mjs";
import { REDIRECTS } from "../redirects.mjs";
import { absoluteUrl } from "./_urls.mjs";

const SLUG = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;

/** JSON that is safe inside an inline <script>. */
const scriptJson = (value) => JSON.stringify(value).replace(/</g, "\\u003c");

/**
 * Check a redirect map against the built pages and resolve every target.
 *
 * @returns {Array<{ from: string, to: { page: any, anchor: string }, anchors: Array<[string, { page: any, anchor: string }]> }>}
 * @throws {Error} listing every bad entry
 */
export function planRedirects(redirects, pages) {
  const bySlug = new Map(pages.map((page) => [page.slug, page]));
  const problems = [];
  const fail = (message) => {
    problems.push(message);
    return null;
  };
  const target = (from, spec, base) => {
    if (typeof spec !== "string" || spec === "") return fail(`${from}: a target must be a slug, "slug#anchor" or "#anchor"`);
    const hashAt = spec.indexOf("#");
    const slug = hashAt >= 0 ? spec.slice(0, hashAt) : spec;
    const anchor = hashAt >= 0 ? spec.slice(hashAt + 1) : "";
    const page = slug === "" ? base : bySlug.get(slug);
    if (!page) return fail(`${from} -> ${spec}: ${slug === "" ? "an anchor-only target needs a page in `to`" : `no page ${slug} on the site`}`);
    if (anchor && !page.headings.some((heading) => heading.id === anchor)) return fail(`${from} -> ${spec}: no heading #${anchor} on ${page.slug}`);
    return { page, anchor };
  };

  const plan = [];
  for (const [from, entry] of Object.entries(redirects)) {
    if (!SLUG.test(from) || /\.(html|md)$/.test(from)) {
      problems.push(`${JSON.stringify(from)}: an old slug is a site path without .html, such as "guides/memory"`);
      continue;
    }
    if (bySlug.has(from) || from === "404") {
      problems.push(`${from}: that page still builds, so a redirect stub would overwrite it`);
      continue;
    }
    const spec = typeof entry === "string" ? { to: entry } : entry;
    if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
      problems.push(`${from}: an entry is "new/slug" or { to, anchors }`);
      continue;
    }
    const to = target(from, spec.to, null);
    const anchors = [];
    if (spec.anchors !== undefined && (spec.anchors === null || typeof spec.anchors !== "object" || Array.isArray(spec.anchors))) {
      problems.push(`${from}: anchors must map each old #fragment to "page#anchor" or "#anchor"`);
    } else {
      for (const [fragment, value] of Object.entries(spec.anchors ?? {})) {
        if (fragment === "" || fragment.startsWith("#")) problems.push(`${from}: write the old fragment ${JSON.stringify(fragment)} without its #`);
        const resolved = target(`${from}#${fragment}`, value, to?.page ?? null);
        if (resolved) anchors.push([fragment, resolved]);
      }
    }
    if (to) plan.push({ from, to, anchors });
  }
  if (problems.length > 0) throw new Error(`redirects.mjs has ${problems.length} bad entr${problems.length === 1 ? "y" : "ies"}:\n  ${problems.join("\n  ")}`);
  return plan;
}

/** The stub HTML for one planned redirect. */
export function redirectStub({ from, to, anchors }, baseUrl = "") {
  const url = ({ page, anchor }) => `${pageUrl(from, page.slug, baseUrl)}${anchor ? `#${anchor}` : ""}`;
  const destination = url(to);
  const canonical = absoluteUrl(`${to.page.slug}.html`, baseUrl) ?? pageUrl(from, to.page.slug, baseUrl);
  const map = Object.fromEntries(anchors.map(([fragment, resolved]) => [fragment, url(resolved)]));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Moved: ${escapeHtml(to.page.title)}</title>
<meta name="robots" content="noindex">
<link rel="canonical" href="${escapeHtml(canonical)}">
<script>
var m=${scriptJson(map)},h=location.hash.slice(1),k=h;try{k=decodeURIComponent(h)}catch(e){}
location.replace({}.hasOwnProperty.call(m,k)?m[k]:${scriptJson(pageUrl(from, to.page.slug, baseUrl))}+(h?"#"+h:${scriptJson(to.anchor ? `#${to.anchor}` : "")}));
</script>
<noscript><meta http-equiv="refresh" content="0; url=${escapeHtml(destination)}"></noscript>
</head>
<body>
<p>This page has moved to <a href="${escapeHtml(destination)}">${escapeHtml(to.page.title)}</a>.</p>
</body>
</html>
`;
}

export const emitter = {
  name: "redirect-stubs",
  order: 5,
  async emit({ config, pages, result, writeFile }) {
    const plan = planRedirects(config.redirects ?? REDIRECTS, pages);
    for (const redirect of plan) await writeFile(`${redirect.from}.html`, redirectStub(redirect, config.baseUrl));
    result.redirects = plan.length;
  }
};
