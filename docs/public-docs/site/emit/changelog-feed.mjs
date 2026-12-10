/**
 * @module emit/changelog-feed
 *
 * `changelog.atom`: an Atom feed of the changelog page's dated entries (emit/_changelog.mjs
 * says which page and which headings), newest date as the feed's `<updated>`. Written only
 * when the site has such a page.
 *
 * Each entry's content is that section of the rendered page, with `xml:base` set to the
 * page so its relative links resolve. Atom ids must be absolute and stable: the page's
 * absolute URL under an absolute `--base-url`, otherwise its source URL on the repository
 * host (GitHub uses the same heading anchors), with `#<anchor>` per entry. Dates are
 * midnight UTC; the output depends only on the page, never on when it was built.
 */

import { escapeHtml } from "../lib/html.mjs";
import { changelogFeed } from "./_changelog.mjs";
import { absoluteUrl, escapeXml, siteHref } from "./_urls.mjs";

/** The HTML of one H2 section of a rendered page, without the heading itself. */
function sectionHtml(html, id) {
  const open = html.indexOf(`<h2 id="${escapeHtml(id)}">`);
  if (open < 0) return "";
  const start = html.indexOf("</h2>", open) + "</h2>".length;
  const next = html.indexOf("<h2 ", start);
  return html.slice(start, next < 0 ? html.length : next).trim();
}

/** The Atom document for one build, or null when the site has no dated changelog. */
export function changelogAtom(site) {
  const feed = changelogFeed(site);
  if (!feed) return null;
  const { page, entries, updated } = feed;
  const { baseUrl } = site.config;
  const target = `${page.slug}.html`;
  const pageHref = siteHref("changelog.atom", target, baseUrl);
  const id = absoluteUrl(target, baseUrl) ?? (page.sourceUrl || `urn:x-omega-docs:${page.slug}`);
  const stamp = (date) => `${date}T00:00:00Z`;
  const lines = [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<feed xmlns="http://www.w3.org/2005/Atom">`,
    `  <title>${escapeXml(`${site.shell.siteTitle}: ${page.title}`)}</title>`,
    `  <id>${escapeXml(id)}</id>`,
    `  <updated>${stamp(updated)}</updated>`,
    `  <link rel="alternate" type="text/html" href="${escapeXml(pageHref)}"/>`,
    `  <link rel="self" type="application/atom+xml" href="${escapeXml(siteHref("changelog.atom", "changelog.atom", baseUrl))}"/>`,
    `  <author><name>Omega contributors</name></author>`
  ];
  for (const entry of entries) {
    lines.push(
      `  <entry>`,
      `    <title>${escapeXml(entry.title)}</title>`,
      `    <id>${escapeXml(`${id}#${entry.id}`)}</id>`,
      `    <updated>${stamp(entry.date)}</updated>`,
      `    <link rel="alternate" type="text/html" href="${escapeXml(`${pageHref}#${entry.id}`)}"/>`,
      `    <content type="html" xml:base="${escapeXml(pageHref)}">${escapeXml(sectionHtml(page.html, entry.id))}</content>`,
      `  </entry>`
    );
  }
  lines.push(`</feed>`);
  return `${lines.join("\n")}\n`;
}

export const emitter = {
  name: "changelog-feed",
  order: 70,
  async emit(site) {
    const atom = changelogAtom(site);
    if (atom) await site.writeFile("changelog.atom", atom);
  }
};
