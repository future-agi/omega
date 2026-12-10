/**
 * @module emit/_head
 *
 * Tags the emitters add to a page's `<head>`, after the shell has rendered it. A helper
 * the emitters share; the leading `_` keeps it out of the emitter registry.
 *
 *   always                         <script type="application/ld+json">: a TechArticle (headline,
 *                                  description, version = doc-version, dateModified = the page's
 *                                  content date when the content-dates emitter set one, url under an
 *                                  absolute base) and a BreadcrumbList (tab, groups, page; `item` URLs
 *                                  under an absolute base only). Data, not script: it runs nothing.
 *   always                         <link rel="alternate" type="text/markdown"> to the page's twin
 *   absolute --base-url            <link rel="canonical">, og:url, og:site_name
 *   absolute --base-url + image    og:image and twitter:card, when OG_IMAGE exists in the docs tree
 *   changelog page and home page   <link rel="alternate" type="application/atom+xml">, when the feed is written
 *
 * The shell already writes og:title, og:description and og:type. These tags belong to
 * the outputs this directory writes (the twin, the feed, the image), which is why they are
 * added here rather than in the shell.
 */

import { existsSync } from "node:fs";
import path from "node:path";
import { escapeHtml } from "../lib/html.mjs";
import { navFor } from "../shell/_nav.mjs";
import { agentContext } from "./_agent.mjs";
import { changelogFeed } from "./_changelog.mjs";
import { absoluteUrl, isAbsoluteBase, siteHref } from "./_urls.mjs";

/** The site's one social-preview image, relative to the docs tree (`_` directories never build as pages). */
export const OG_IMAGE = "_assets/og-image.png";
/** Where the build writes it. */
export const OG_IMAGE_OUTPUT = "og-image.png";

/** The social-preview image to copy, as a repo-relative path, or null (no image, or no absolute base URL). */
export function ogImageSource({ config, repoRoot }) {
  if (!isAbsoluteBase(config.baseUrl)) return null;
  const file = path.join(config.docsDir, ...OG_IMAGE.split("/"));
  if (!existsSync(file)) return null;
  return path.relative(repoRoot, file).split(path.sep).join("/");
}

/** The page's structured data (schema.org JSON-LD), as an object. */
export function structuredData(site, page) {
  const { config, shell, groups } = site;
  const url = (slug) => absoluteUrl(`${slug}.html`, config.baseUrl);
  const article = {
    "@type": "TechArticle",
    headline: page.title,
    description: page.description,
    inLanguage: "en",
    version: agentContext(site).docVersion,
    isPartOf: { "@type": "WebSite", name: shell.siteTitle }
  };
  if (typeof page.lastChanged === "string") article.dateModified = page.lastChanged;
  if (url(page.slug)) article.url = url(page.slug);
  const crumbs = [...navFor(groups, page.slug).crumbs, { title: page.title, slug: page.slug }];
  const itemListElement = crumbs.map((crumb, index) => {
    const item = { "@type": "ListItem", position: index + 1, name: crumb.title };
    if (crumb.slug && url(crumb.slug)) item.item = url(crumb.slug);
    return item;
  });
  return { "@context": "https://schema.org", "@graph": [article, { "@type": "BreadcrumbList", itemListElement }] };
}

/** The extra `<head>` tags of one page. */
export function headTags(site, page) {
  const { config, shell } = site;
  const own = `${page.slug}.html`;
  const data = JSON.stringify(structuredData(site, page)).replace(/</g, "\\u003c");
  const tags = [
    `<script type="application/ld+json">${data}</script>`,
    `<link rel="alternate" type="text/markdown" href="${escapeHtml(siteHref(own, `${page.slug}.md`, config.baseUrl))}">`
  ];
  const canonical = absoluteUrl(own, config.baseUrl);
  if (canonical) {
    tags.push(
      `<link rel="canonical" href="${escapeHtml(canonical)}">`,
      `<meta property="og:url" content="${escapeHtml(canonical)}">`,
      `<meta property="og:site_name" content="${escapeHtml(shell.siteTitle)}">`
    );
  }
  if (ogImageSource(site)) {
    tags.push(
      `<meta property="og:image" content="${escapeHtml(absoluteUrl(OG_IMAGE_OUTPUT, config.baseUrl))}">`,
      `<meta property="og:image:alt" content="${escapeHtml(shell.siteTitle)}">`,
      `<meta name="twitter:card" content="summary_large_image">`
    );
  }
  const feed = changelogFeed(site);
  if (feed && (page.slug === feed.page.slug || page.slug === "index")) {
    const title = `${shell.siteTitle}: ${feed.page.title}`;
    tags.push(`<link rel="alternate" type="application/atom+xml" title="${escapeHtml(title)}" href="${escapeHtml(siteHref(own, "changelog.atom", config.baseUrl))}">`);
  }
  return tags;
}

/** `html` with `tags` written just before its `</head>`. */
export function withHeadTags(html, tags) {
  if (tags.length === 0) return html;
  const at = html.indexOf("</head>");
  if (at < 0) throw new Error("emit/_head: the rendered page has no </head> to add its tags before");
  return `${html.slice(0, at)}${tags.join("\n")}\n${html.slice(at)}`;
}
