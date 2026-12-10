/**
 * @module shell
 *
 * The HTML shell for the generated documentation site: the page skeleton and its chrome,
 * with the inlined CSS and JS (assembled from `assets/css/*.css` and `assets/js/*.js`, see
 * shell/_assets.mjs). A built site is a folder of files that opens from disk, an S3
 * bucket, GitHub Pages, or any static host with no CDN, no fonts, and no network calls.
 *
 * The page, top to bottom (spec section 4.3):
 *
 *   skip link, announcement banner                      _header.mjs, _banner.mjs
 *   header: brand, search, GitHub, theme toggle;        _header.mjs
 *           the top-level tabs; the mobile bar
 *   sidebar (the current tab's groups; a drawer         _sidebar.mjs, _nav.mjs
 *           below 860 px)
 *   main:   breadcrumb + "Copy page", "On this page"    _page-tools.mjs, _toc.mjs
 *           (narrow screens), <article>, edit/report
 *           links, previous/next, footer                _pager.mjs
 *   "On this page" column (from 1,180 px)               _toc.mjs
 *
 * Pages live at any depth (`guides/tools.html`), so every internal URL here is
 * produced by the `href(slug)` function the build passes in, never hard-coded.
 *
 * Other features add markup to the page through SLOTS instead of editing the
 * skeleton. Every module in this directory (see lib/discover.mjs for which) exports a
 * `part`:
 *
 *   export const part = {
 *     slot: "head",          // one of SLOTS
 *     order: 10,             // order within the slot; two parts of one slot may not share one
 *     render(args) { ... }   // HTML, or "" to add nothing to this page
 *   };
 *
 * `args` are renderPage's arguments (page, groups, href, root, previous, next, siteTitle,
 * repoUrl, builtAt). Each non-empty part is written on its own line. A slot with no
 * parts writes nothing.
 */

import { assertUnique, discover } from "../lib/discover.mjs";
import { escapeHtml } from "../lib/html.mjs";
import { SCRIPT, STYLES } from "./_assets.mjs";
import { BANNER } from "./_banner.mjs";
import { headerHtml } from "./_header.mjs";
import { navFor, slugsOf } from "./_nav.mjs";
import { pageFootHtml, pageHeadHtml } from "./_page-tools.mjs";
import { pagerHtml } from "./_pager.mjs";
import { sidebarHtml } from "./_sidebar.mjs";
import { tocHtml, tocInlineHtml } from "./_toc.mjs";

export { SCRIPT, STYLES };

/**
 * Where parts go:
 *   head     end of <head>, after the inlined styles (meta tags, links, the theme script);
 *   search   the header's first row, between the brand and the GitHub link (the search box);
 *   scripts  end of <body>, after `window.OMEGA_ROOT` is set and before the site script;
 *   body     end of <body>, after the site script.
 */
export const SLOTS = ["head", "search", "scripts", "body"];

const entries = await discover(new URL(".", import.meta.url), "part", { ordered: true });
for (const { file, value } of entries) {
  if (!SLOTS.includes(value.slot)) throw new Error(`${file}: part.slot must be one of ${SLOTS.join(", ")}`);
  if (typeof value.render !== "function") throw new Error(`${file}: part.render must be a function`);
}
assertUnique(entries, (part) => `${part.slot}@${part.order}`, "slot position");

/** The registered parts, in page order within each slot. */
export const PARTS = entries.map((entry) => entry.value);

function slot(name, args) {
  return PARTS.filter((part) => part.slot === name)
    .map((part) => part.render(args))
    .filter(Boolean)
    .map((html) => `${html}\n`)
    .join("");
}

/**
 * One HTML page.
 *
 * @param {object} args
 * @param {{ slug: string, title: string, html: string, headings: any[], description: string, sourcePath?: string, sourceUrl?: string }} args.page
 * @param {Array<{ title: string, tab?: string, items: any[] }>} args.groups  sidebar groups; an item is `{ page }` or a nested `{ title, items }`
 * @param {(slug: string) => string} args.href  URL of another page as written on this one
 * @param {string} args.root  prefix that reaches the site root from this page (`../` per level, or the base URL)
 */
export function renderPage(args) {
  const { page, groups, href, root, previous, next, siteTitle, repoUrl, builtAt } = args;
  const title = page.slug === "index" ? siteTitle : `${page.title} · ${siteTitle}`;
  const nav = navFor(groups, page.slug);
  const search = slot("search", args).trimEnd();
  const tabbed = nav.tabs.length > 0 ? ' class="has-tabs"' : "";
  // Repository links only when the build declares the repository public (`--repo-public`,
  // A4-CR3.5; emit/build-info.mjs puts the flag on every page): a private repository's links 404.
  const repoPublic = Boolean(page.buildInfo?.repoPublic);
  const repoLink = repoPublic ? `\n      <span class="links"><a href="${escapeHtml(repoUrl)}" target="_blank" rel="noopener noreferrer">Source repository</a></span>` : "";
  return `<!doctype html>
<html lang="en"${tabbed}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(page.description)}">
<meta name="color-scheme" content="light dark">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(page.description)}">
<meta property="og:type" content="article">
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect width='32' height='32' rx='8' fill='%2316181d'/><text x='16' y='23' font-size='20' font-family='monospace' font-weight='700' fill='white' text-anchor='middle'>&#937;</text></svg>">
<style>${STYLES}</style>
${slot("head", args)}</head>
<body>
${headerHtml({ nav, banner: BANNER, built: slugsOf(groups), href, repoUrl, repoPublic, search })}
<div class="layout">
  ${sidebarHtml(nav, page.slug, href)}
  <div class="backdrop" hidden></div>
  <main id="content" tabindex="-1">${pageHeadHtml({ page, crumbs: nav.crumbs, href, root })}${tocInlineHtml(page.headings)}<article>${page.html}</article>
    ${pageFootHtml({ page, repoUrl })}
    ${pagerHtml(previous, next, href)}
    <footer class="foot">
      <span>Apache-2.0 · built ${escapeHtml(builtAt)}</span>${repoLink}
    </footer>
  </main>
  ${tocHtml(page.headings)}
</div>
<script>window.OMEGA_ROOT=${JSON.stringify(root).replace(/</g, "\\u003c")};</script>
${slot("scripts", args)}<script>${SCRIPT}</script>
${slot("body", args)}</body>
</html>
`;
}
