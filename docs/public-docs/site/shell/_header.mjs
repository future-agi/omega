/**
 * @module shell/_header
 *
 * Everything above the page grid, in reading order:
 *
 *   1. the skip link, the first thing a keyboard reaches (it jumps to `<main id="content">`);
 *   2. the announcement banner (shell/_banner.mjs);
 *   3. the sticky header:
 *      - row 1: brand, the `search` slot, the GitHub link (only when the build declares the
 *        repository public, `--repo-public`; A4-CR3.5) and the theme toggle;
 *      - row 2: the top-level tabs, when NAV declares any (hidden below 860 px, where the
 *        drawer lists them instead);
 *      - the mobile bar, shown below 860 px only: the menu button and the breadcrumb.
 *
 * The theme toggle holds three icons and CSS shows the one for the current mode
 * (assets/css/20-header.css), so the icon is right before any script runs.
 */

import { escapeHtml } from "../lib/html.mjs";
import { bannerHtml } from "./_banner.mjs";
import { icon } from "./_icons.mjs";

/** The top-level tab links; `current` is marked with `aria-current`. */
export function tabLinks(tabs, current, href) {
  return tabs
    .map((tab) => {
      const mark = tab === current ? ' aria-current="true"' : "";
      return `<a href="${escapeHtml(href(tab.first.slug))}"${mark}>${escapeHtml(tab.title)}</a>`;
    })
    .join("");
}

/** The breadcrumb as plain text, for the narrow mobile bar. */
function crumbText(crumbs) {
  return crumbs.map((crumb) => escapeHtml(crumb.title)).join(' <span aria-hidden="true">›</span> ');
}

/**
 * @param {{ nav: ReturnType<import("./_nav.mjs").navFor>, banner: any, built: Set<string>, href: (slug: string) => string,
 *   repoUrl: string, repoPublic?: boolean, search: string }} args  `search` is the rendered `search` slot;
 *   the GitHub link is written only with `repoPublic` (a private repository's link would 404)
 */
export function headerHtml({ nav, banner, built, href, repoUrl, repoPublic = false, search }) {
  const github = repoPublic
    ? `<a class="icon-btn" href="${escapeHtml(repoUrl)}" target="_blank" rel="noopener noreferrer" aria-label="Omega on GitHub, opens in a new tab" title="Omega on GitHub">${icon("github")}</a>\n  `
    : "";
  const tabs = nav.tabs.length > 0 ? `\n  <nav class="tabs" aria-label="Sections">${tabLinks(nav.tabs, nav.tab, href)}</nav>` : "";
  return `<a class="skip-link" href="#content">Skip to content</a>
${bannerHtml(banner, built, href)}
<header class="top">
  <div class="bar">
  <a class="brand" href="${escapeHtml(href("index"))}"><span class="mark">Ω</span>Omega<span class="tag">Developer docs</span></a>
  <span class="spacer"></span>
  ${search ? `${search}\n  ` : ""}${github}<button class="icon-btn" id="theme-toggle" type="button" aria-label="Colour theme: system" title="Colour theme: system">${icon("system", "i-system")}${icon("sun", "i-light")}${icon("moon", "i-dark")}</button>
  </div>${tabs}
  <div class="mobile-bar">
    <button class="icon-btn" id="menu-toggle" type="button" aria-label="Open navigation" aria-controls="sidebar" aria-expanded="false">${icon("menu")}</button>
    <span class="crumb-text">${crumbText(nav.crumbs)}</span>
  </div>
</header>`;
}
