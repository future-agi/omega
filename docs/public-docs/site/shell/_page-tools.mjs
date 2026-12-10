/**
 * @module shell/_page-tools
 *
 * The rows around a page's article, outside `<article>` (which holds the page's own
 * content only):
 *
 *   - above it, the breadcrumb (tab › group › nested group), which is also the section
 *     label over the H1, and the "Copy page" menu;
 *   - below it, the feedback row and the "Last changed" line.
 *
 * The menu is a `<details>` disclosure, so it opens and closes with no script. Its items,
 * in order (A4 E12):
 *
 *   Copy as Markdown   fetches the page's `.md` twin (`<slug>.md`, written by emit/) and
 *                      copies it. Hidden until assets/js/60-page-actions.js shows it on an
 *                      http(s) page: `fetch` cannot read `file://`.
 *   View as Markdown   a link to the `.md` twin.
 *   Open in Claude     a new chat whose prompt names the twin's canonical URL
 *   Open in ChatGPT    (shell/_actions.mjs). Written only when `--base-url` is absolute:
 *   Open in Cursor     without one there is no URL another service could read.
 *   Open on GitHub     the page's source at the build's `--repo-ref` (`page.sourceUrl`).
 *                      Written only when the repository is public (`--repo-public`).
 *   Copy link          the page URL, without its `#fragment`.
 *
 * Below the article (shell/_feedback.mjs, shell/_last-changed.mjs):
 *
 *   Something wrong?  Report a problem · Suggest an edit     only with `--repo-public`
 *   Last changed 2026-09-24 · Tested at `1f1b2035e8a1`       whenever the build knows either
 *
 * What the build knows arrives on the page object, because the shell passes these
 * functions the page and not the build options:
 *
 *   page.buildInfo    { repoPublic, docVersion, testedAt }, set by emit/build-info.mjs
 *   page.lastChanged  the page's content date, set by the content-dates emitter (B10)
 *
 * A page with no `sourceUrl` (the 404 page) gets neither the menu nor the rows.
 */

import { escapeHtml } from "../lib/html.mjs";
import { ASK_PROMPT, OPEN_IN, openInLinks } from "./_actions.mjs";
import { editUrl, feedbackHtml, reportUrl } from "./_feedback.mjs";
import { icon } from "./_icons.mjs";
import { lastChangedHtml } from "./_last-changed.mjs";

export { ASK_PROMPT, editUrl, OPEN_IN, reportUrl };

const EXTERNAL = 'target="_blank" rel="noopener noreferrer"';

function crumbsHtml(crumbs, href) {
  if (crumbs.length === 0) return "";
  const items = crumbs
    .map((crumb) => (crumb.slug ? `<li><a href="${escapeHtml(href(crumb.slug))}">${escapeHtml(crumb.title)}</a></li>` : `<li>${escapeHtml(crumb.title)}</li>`))
    .join("");
  return `<nav class="crumbs" aria-label="Breadcrumb"><ol>${items}</ol></nav>`;
}

function item(iconName, title, note) {
  return `${icon(iconName)}<span><span class="pa-t">${escapeHtml(title)}</span><small>${escapeHtml(note)}</small></span>`;
}

function menuHtml(page, href) {
  const markdown = href(page.slug).replace(/\.html$/, ".md");
  const info = page.buildInfo ?? {};
  const openIn = openInLinks(markdown)
    .map((link) => `<a href="${escapeHtml(link.href)}" ${EXTERNAL}>${item("chat", link.label, link.note)}</a>`)
    .join("");
  const github = info.repoPublic ? `<a href="${escapeHtml(page.sourceUrl)}" ${EXTERNAL}>${item("github", "Open on GitHub", "The Markdown source file")}</a>` : "";
  return (
    `<details class="page-actions">` +
    `<summary>${icon("copy")}<span>Copy page</span>${icon("chevron", "i-chev")}</summary>` +
    `<div class="pa-menu">` +
    `<button type="button" data-copy="md" data-src="${escapeHtml(markdown)}" hidden>${item("copy", "Copy as Markdown", "The page as Markdown, for an LLM")}</button>` +
    `<a href="${escapeHtml(markdown)}">${item("file", "View as Markdown", "The page as plain text")}</a>` +
    openIn +
    github +
    `<button type="button" data-copy="link">${item("link", "Copy link", "This page's address")}</button>` +
    `</div></details>`
  );
}

/** The row above the article: breadcrumb, then the Copy page menu. Empty when it would hold nothing. */
export function pageHeadHtml({ page, crumbs, href }) {
  const crumbRow = crumbsHtml(crumbs, href);
  const menu = page.sourceUrl ? menuHtml(page, href) : "";
  if (!crumbRow && !menu) return "";
  return `<div class="page-head">${crumbRow}${menu}</div>`;
}

/** The rows under the article: feedback (public repositories only), then the Last changed line. */
export function pageFootHtml({ page, repoUrl }) {
  if (!page.sourceUrl) return "";
  const info = page.buildInfo ?? {};
  return `${feedbackHtml({ page, repoUrl, repoPublic: Boolean(info.repoPublic), docVersion: info.docVersion })}${lastChangedHtml(page)}`;
}
