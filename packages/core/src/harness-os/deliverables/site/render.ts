/**
 * @module harness-os/deliverables/site/render
 *
 * `renderSiteHtml` — a PURE function that turns a {@link SiteSpec} into ONE self-contained, themed, responsive
 * HTML site (inline CSS + JS, no external dependency, no network, no web fonts). Purity is the load-bearing
 * property: the rendered bytes are a deterministic function of the spec, so the site's HTML hash is
 * reproducible and verifiable by anyone holding the spec — the provable edge over an opaque export.
 *
 * All copy originates from a model, so it is untrusted content: every string is HTML-escaped before it reaches
 * the document. The renderer never fetches, never emits an external `src`/`href` to a remote host, and never
 * embeds script beyond the fixed router/toggle in `./render-chrome.ts`.
 */

import { notesHtml } from "../facts.js";
import { siteLinks, type SiteLinks, type SitePlace } from "./links.js";
import { SITE_STYLESHEET, siteScript, siteThemeVars } from "./render-chrome.js";
import type {
  SiteFeaturesSection,
  SiteFooterSection,
  SiteGallerySection,
  SiteHeroSection,
  SiteLink,
  SitePage,
  SiteSection,
  SiteSpec,
  SiteTextSection,
  SiteThemeMode
} from "./types.js";

/** Options for {@link renderSiteHtml}. */
export interface RenderSiteOptions {
  /** Force the initial light/dark appearance (the in-page toggle still flips it). Defaults to the spec's mode. */
  readonly theme?: SiteThemeMode;
}

/** Render a site spec to a complete, standalone HTML document. Pure + deterministic. */
export function renderSiteHtml(spec: SiteSpec, options: RenderSiteOptions = {}): string {
  const mode: SiteThemeMode = options.theme ?? spec.theme.mode;
  const links = siteLinks(spec);
  const nav = spec.nav
    .map((item) => `<a href="${escapeAttr(links.href(item))}">${escapeHtml(item.label)}</a>`)
    .join("");
  const toggleIcon = mode === "dark" ? "☀" : "☽"; // sun (→ light) / moon (→ dark)
  const notes = notesHtml(spec);
  const pages = spec.pages.map((page, index) => renderPage(page, index, links)).join("\n");

  return `<!doctype html>
<html lang="en" data-theme="${mode}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(spec.name)}</title>
<meta name="description" content="${escapeAttr(spec.tagline ?? spec.name)}">
<meta name="generator" content="omega-site/v1">
<style>${siteThemeVars(spec.theme)}
${SITE_STYLESHEET}</style>
</head>
<body>
<header class="site-header"><div class="wrap">
<a class="brand" href="#/">${escapeHtml(spec.name)}</a>
<nav class="nav">${nav}<button class="theme-toggle" type="button" aria-label="Toggle light or dark theme" aria-pressed="${mode === "dark"}">${toggleIcon}</button></nav>
</div></header>
<main>${notes !== "" ? `<div class="wrap">${notes}</div>` : ""}
${pages}
</main>
<script>${siteScript()}</script>
</body>
</html>`;
}

/** Render one page: a routed container whose sections render by kind. The home page starts active. */
function renderPage(page: SitePage, pageIndex: number, links: SiteLinks): string {
  const active = page.path === "/" ? " is-active" : "";
  const sections = page.sections.map((section, i) => renderSection(section, { page: pageIndex, index: i }, links)).join("\n");
  return `<div class="page${active}" data-path="${escapeAttr(page.path)}">
${sections}
</div>`;
}

function renderSection(section: SiteSection, place: SitePlace, links: SiteLinks): string {
  const id = escapeAttr(links.id(place));
  const href: Href = (link) => escapeAttr(links.href(link, place));
  switch (section.kind) {
    case "hero":
      return renderHero(section, id, href);
    case "features":
      return renderFeatures(section, id);
    case "gallery":
      return renderGallery(section, id);
    case "cta":
      return renderCta(section, id, href);
    case "text":
      return renderText(section, id);
    case "footer":
      return renderFooter(section, id, href);
    default:
      return "";
  }
}

/** Where a link of one section leads, ready for an attribute. */
type Href = (link: SiteLink) => string;

function renderHero(hero: SiteHeroSection, id: string, href: Href): string {
  const ctas = [
    hero.primaryCta ? button(hero.primaryCta, href, "btn-primary") : "",
    hero.secondaryCta ? button(hero.secondaryCta, href, "btn-secondary") : ""
  ].join("");
  const highlights = hero.highlights?.length
    ? `<div class="highlights">${hero.highlights.map((h) => `<span class="chip">${escapeHtml(h)}</span>`).join("")}</div>`
    : "";
  return `<section class="hero" id="${id}"><div class="wrap">
${hero.eyebrow ? `<span class="eyebrow">${escapeHtml(hero.eyebrow)}</span>` : ""}
<h1>${escapeHtml(hero.headline)}</h1>
${hero.subhead ? `<p class="subhead">${escapeHtml(hero.subhead)}</p>` : ""}
${ctas ? `<div class="cta-row">${ctas}</div>` : ""}
${highlights}
</div></section>`;
}

function renderFeatures(section: SiteFeaturesSection, id: string): string {
  const cards = section.features
    .map(
      (f) => `<div class="feature-card">
${f.icon ? `<div class="feature-icon">${escapeHtml(f.icon)}</div>` : ""}
<h3>${escapeHtml(f.title)}</h3>
${f.description ? `<p>${escapeHtml(f.description)}</p>` : ""}
</div>`
    )
    .join("");
  return `<section class="section" id="${id}"><div class="wrap">
${sectionHead(section.eyebrow, section.title, section.subtitle)}
<div class="feature-grid">${cards}</div>
</div></section>`;
}

function renderGallery(section: SiteGallerySection, id: string): string {
  const tiles = section.items
    .map(
      (item) => `<div class="gallery-tile"><div class="cap">
${item.title ? `<strong>${escapeHtml(item.title)}</strong>` : ""}
${item.caption ? `<span>${escapeHtml(item.caption)}</span>` : ""}
</div></div>`
    )
    .join("");
  return `<section class="section" id="${id}"><div class="wrap">
${sectionHead(section.eyebrow, section.title, section.subtitle)}
<div class="gallery-grid">${tiles}</div>
</div></section>`;
}

function renderCta(section: Extract<SiteSection, { kind: "cta" }>, id: string, href: Href): string {
  return `<section class="section" id="${id}"><div class="wrap"><div class="cta-band">
<h2>${escapeHtml(section.title)}</h2>
${section.subtitle ? `<p>${escapeHtml(section.subtitle)}</p>` : ""}
${section.cta ? button(section.cta, href, "btn") : ""}
</div></div></section>`;
}

function renderText(section: SiteTextSection, id: string): string {
  const blocks = section.blocks
    .map(
      (b) => `<div class="block">
${b.heading ? `<h3>${escapeHtml(b.heading)}</h3>` : ""}
${paragraphs(b.body)}
</div>`
    )
    .join("");
  return `<section class="section" id="${id}"><div class="wrap prose">
${section.eyebrow ? `<span class="eyebrow">${escapeHtml(section.eyebrow)}</span>` : ""}
${section.title ? `<h2>${escapeHtml(section.title)}</h2>` : ""}
${blocks}
</div></section>`;
}

function renderFooter(footer: SiteFooterSection, id: string, href: Href): string {
  const columns = (footer.columns ?? [])
    .map(
      (col) => `<div class="footer-col">
${col.heading ? `<h4>${escapeHtml(col.heading)}</h4>` : ""}
${col.links.map((l) => `<a href="${href(l)}">${escapeHtml(l.label)}</a>`).join("")}
</div>`
    )
    .join("");
  const brand = footer.brand ?? "";
  return `<footer class="site-footer" id="${id}"><div class="wrap">
<div class="footer-top">
<div class="footer-brand">
${brand ? `<div class="fb-name">${escapeHtml(brand)}</div>` : ""}
${footer.tagline ? `<p>${escapeHtml(footer.tagline)}</p>` : ""}
</div>
${columns}
</div>
<div class="footer-bottom">
<span>${escapeHtml(footer.copyright ?? (brand ? `© ${brand}` : ""))}</span>
</div>
</div></footer>`;
}

// --- helpers ---------------------------------------------------------------

function sectionHead(eyebrow: string | undefined, title: string | undefined, subtitle: string | undefined): string {
  if (eyebrow === undefined && title === undefined && subtitle === undefined) return "";
  return `<div class="section-head">
${eyebrow ? `<span class="eyebrow">${escapeHtml(eyebrow)}</span>` : ""}
${title ? `<h2>${escapeHtml(title)}</h2>` : ""}
${subtitle ? `<p class="subtitle">${escapeHtml(subtitle)}</p>` : ""}
</div>`;
}

function button(link: SiteLink, href: Href, className: string): string {
  return `<a class="btn ${className}" href="${href(link)}">${escapeHtml(link.label)}</a>`;
}

/** Split a body string into one or more escaped `<p>` paragraphs on blank lines / newlines. */
function paragraphs(body: string): string {
  return body
    .split(/\n{2,}|\r?\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .map((p) => `<p>${escapeHtml(p)}</p>`)
    .join("");
}

/** HTML-escape text content. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** HTML-escape an attribute value (quotes + angle brackets). */
export function escapeAttr(value: string): string {
  return escapeHtml(value);
}
