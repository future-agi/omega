/**
 * @module harness-os/deliverables/site/normalize
 *
 * `normalizeSiteSpec` — repair ANY loose object (a model response, a hand-authored draft, an older spec) into a
 * valid, deterministic {@link SiteSpec}. This is the safety net that lets the generation prompt optimize for
 * rich content rather than perfect schema compliance: whatever shape comes back, the normalizer coerces it into
 * a well-formed site — a home page that opens with a hero and closes with a footer, a resolved theme, and a
 * navigation bar (derived from the pages/sections when the model omits one).
 *
 * Determinism is load-bearing: no timestamps, no random ids. The same loose input always yields the same spec,
 * so the content hash (`./content-id.ts`) is stable and the rendered HTML is reproducible.
 */

import { capped, factsTitle, normalizeFacts, type DeliverableFactsInput } from "../facts.js";
import { SITE_SPEC_VERSION } from "./types.js";
import type {
  SiteFeature,
  SiteFooterColumn,
  SiteGalleryItem,
  SiteLink,
  SiteNavItem,
  SitePage,
  SitePalettePreset,
  SiteSection,
  SiteSpec,
  SiteTextBlock,
  SiteThemeMode
} from "./types.js";
import { DEFAULT_SITE_PRESET, isSitePalettePreset, resolveSiteTheme } from "./themes.js";

/** Bounds that keep a spec sane no matter how exuberant the model gets. */
export const MAX_PAGES = 6;
export const MAX_SECTIONS_PER_PAGE = 12;
export const MAX_FEATURES = 9;
export const MAX_GALLERY_ITEMS = 12;
export const MAX_TEXT_BLOCKS = 8;
export const MAX_FOOTER_COLUMNS = 4;
const MAX_HIGHLIGHTS = 4;
const MAX_NAV_ITEMS = 6;

/** Extra context threaded through normalization (input brief, generator identity) for metadata. */
export interface NormalizeSiteContext {
  readonly input?: { readonly prompt?: string; readonly preset?: SitePalettePreset; readonly mode?: SiteThemeMode } & DeliverableFactsInput;
  readonly generator?: string;
}

/** The DOM id of a section without a name of its own, unless a link names it (`./links.ts`); the derived nav links to it. */
export function sectionDomId(pageIndex: number, sectionIndex: number): string {
  return `sec-${pageIndex}-${sectionIndex}`;
}

/** Repair a loose object into a valid {@link SiteSpec}. Never throws — always returns a renderable site. */
export function normalizeSiteSpec(raw: unknown, ctx: NormalizeSiteContext = {}): SiteSpec {
  const obj = isRecord(raw) ? raw : {};
  const name = firstNonEmpty(str(obj.name), str(obj.title), str(obj.brand)) ?? "Untitled Site";
  const tagline = optStr(obj.tagline) ?? optStr(obj.subtitle) ?? optStr(obj.description);

  const preset = normalizePreset(obj.theme, ctx.input?.preset);
  const mode = normalizeMode(obj.theme, ctx.input?.mode);
  const theme = resolveSiteTheme(preset, mode);

  const cut: string[] = [];
  const pages = normalizePages(obj, name, tagline, cut);
  const nav = normalizeNav(obj.nav, pages, cut);

  const metadata = buildMetadata(ctx, obj);
  const facts = normalizeFacts(obj, ctx.input, cut);
  return {
    version: SITE_SPEC_VERSION,
    name: factsTitle(name, facts),
    ...(tagline !== undefined ? { tagline } : {}),
    theme,
    nav,
    pages,
    ...(metadata !== undefined ? { metadata } : {}),
    ...facts
  };
}

// --- theme ------------------------------------------------------------------

function normalizePreset(themeRaw: unknown, fallback?: SitePalettePreset): SitePalettePreset {
  const preset = isRecord(themeRaw) ? themeRaw.preset : undefined;
  if (isSitePalettePreset(preset)) return preset;
  if (fallback !== undefined && isSitePalettePreset(fallback)) return fallback;
  return DEFAULT_SITE_PRESET;
}

function normalizeMode(themeRaw: unknown, fallback?: SiteThemeMode): SiteThemeMode | undefined {
  const mode = isRecord(themeRaw) ? themeRaw.mode : undefined;
  if (mode === "dark" || mode === "light") return mode;
  return fallback === "dark" || fallback === "light" ? fallback : undefined;
}

// --- pages + sections -------------------------------------------------------

function normalizePages(obj: Record<string, unknown>, name: string, tagline: string | undefined, cut: string[]): SitePage[] {
  const rawPages = Array.isArray(obj.pages) ? obj.pages : undefined;
  // Tolerate a flattened site where sections sit at the top level (no `pages` wrapper).
  const source: unknown[] =
    rawPages !== undefined && rawPages.length > 0
      ? capped(rawPages, MAX_PAGES, "pages", cut)
      : [{ path: "/", sections: Array.isArray(obj.sections) ? obj.sections : [] }];

  const pages: SitePage[] = source.map((p, index) => {
    const rec = isRecord(p) ? p : {};
    const path = index === 0 ? "/" : normalizePath(str(rec.path), index);
    const sections = normalizeSections(Array.isArray(rec.sections) ? rec.sections : [], {
      pageIndex: index,
      siteName: name,
      tagline,
      isHome: index === 0,
      cut
    });
    const title = optStr(rec.title);
    return { path, ...(title !== undefined ? { title } : {}), sections };
  });

  // Guarantee a home page.
  if (pages.length === 0 || pages[0]!.path !== "/") {
    pages.unshift({
      path: "/",
      sections: normalizeSections([], { pageIndex: 0, siteName: name, tagline, isHome: true, cut })
    });
  }
  return pages;
}

interface SectionCtx {
  readonly pageIndex: number;
  readonly siteName: string;
  readonly tagline: string | undefined;
  readonly isHome: boolean;
  readonly cut: string[];
}

function normalizeSections(rawSections: unknown[], ctx: SectionCtx): SiteSection[] {
  const all = rawSections.map((raw) => withName(coerceSection(raw, ctx.cut), raw)).filter((s): s is SiteSection => s !== undefined);
  // Footers are hoisted to the end below; drop mid-body footers so there is exactly one.
  const body: SiteSection[] = all.filter((section) => section.kind !== "footer");
  const coerced = capped(body, MAX_SECTIONS_PER_PAGE, "sections of a page", ctx.cut);

  // The home page opens with a hero; one is made from the name and the tagline when the model omitted it.
  if (ctx.isHome && (coerced.length === 0 || coerced[0]!.kind !== "hero")) {
    coerced.unshift(defaultHero(ctx.siteName, ctx.tagline));
  }
  // Every page closes with a footer (use the one the model gave, else a sensible default).
  const modelFooter = all.find((s): s is Extract<SiteSection, { kind: "footer" }> => s.kind === "footer");
  coerced.push(modelFooter ?? defaultFooter(ctx.siteName, ctx.tagline));
  return coerced;
}

/** A section keeps the name that the model gave it, so the links to that name find it. */
function withName(section: SiteSection | undefined, raw: unknown): SiteSection | undefined {
  const id = isRecord(raw) ? optStr(raw.id) ?? optStr(raw.anchor) : undefined;
  return section === undefined || id === undefined ? section : { ...section, id };
}

function coerceSection(raw: unknown, cut: string[]): SiteSection | undefined {
  if (!isRecord(raw)) return undefined;
  const kind = inferKind(raw);
  switch (kind) {
    case "hero":
      return {
        kind: "hero",
        ...opt("eyebrow", optStr(raw.eyebrow) ?? optStr(raw.kicker)),
        headline: firstNonEmpty(str(raw.headline), str(raw.title), str(raw.heading)) ?? "Welcome",
        ...opt("subhead", optStr(raw.subhead) ?? optStr(raw.subtitle) ?? optStr(raw.description)),
        ...opt("primaryCta", coerceLink(raw.primaryCta ?? raw.cta)),
        ...opt("secondaryCta", coerceLink(raw.secondaryCta)),
        ...opt("highlights", coerceStringList(raw.highlights ?? raw.chips, MAX_HIGHLIGHTS, "highlights of the first section", cut))
      };
    case "features": {
      const features = coerceFeatures(raw.features ?? raw.items ?? raw.cards, cut);
      return {
        kind: "features",
        ...opt("eyebrow", optStr(raw.eyebrow)),
        ...opt("title", optStr(raw.title) ?? optStr(raw.heading)),
        ...opt("subtitle", optStr(raw.subtitle) ?? optStr(raw.description)),
        features
      };
    }
    case "cta":
      return {
        kind: "cta",
        title: firstNonEmpty(str(raw.title), str(raw.headline), str(raw.heading)) ?? "Ready when you are",
        ...opt("subtitle", optStr(raw.subtitle) ?? optStr(raw.description)),
        ...opt("cta", coerceLink(raw.cta ?? raw.primaryCta ?? raw.button))
      };
    case "gallery": {
      const items = coerceGallery(raw.items ?? raw.images ?? raw.tiles ?? raw.gallery, cut);
      return {
        kind: "gallery",
        ...opt("eyebrow", optStr(raw.eyebrow)),
        ...opt("title", optStr(raw.title) ?? optStr(raw.heading)),
        ...opt("subtitle", optStr(raw.subtitle) ?? optStr(raw.description)),
        items
      };
    }
    case "footer":
      return coerceFooter(raw, cut);
    case "text":
    default:
      return {
        kind: "text",
        ...opt("eyebrow", optStr(raw.eyebrow)),
        ...opt("title", optStr(raw.title) ?? optStr(raw.heading)),
        blocks: coerceTextBlocks(raw.blocks ?? raw.body ?? raw.paragraphs ?? raw.content, cut)
      };
  }
}

/** Infer a section kind from an explicit `kind`/`type`, else from which content fields are present. */
function inferKind(raw: Record<string, unknown>): SiteSection["kind"] {
  const explicit = str(raw.kind) ?? str(raw.type);
  if (explicit === "hero" || explicit === "features" || explicit === "cta" || explicit === "gallery" || explicit === "text" || explicit === "footer") {
    return explicit;
  }
  if (Array.isArray(raw.features) || Array.isArray(raw.cards)) return "features";
  if (Array.isArray(raw.images) || Array.isArray(raw.tiles) || Array.isArray(raw.gallery)) return "gallery";
  if (Array.isArray(raw.columns) || raw.copyright !== undefined) return "footer";
  if (raw.headline !== undefined || raw.primaryCta !== undefined) return "hero";
  if (Array.isArray(raw.blocks) || Array.isArray(raw.paragraphs) || typeof raw.body === "string") return "text";
  if (raw.cta !== undefined || raw.button !== undefined) return "cta";
  return "text";
}

function coerceFeatures(raw: unknown, cut: string[]): SiteFeature[] {
  const arr = Array.isArray(raw) ? raw : [];
  const out = arr
    .map((f): SiteFeature | undefined => {
      const rec = isRecord(f) ? f : { title: typeof f === "string" ? f : "" };
      const title = firstNonEmpty(str(rec.title), str(rec.heading), str(rec.name));
      if (title === undefined) return undefined;
      return {
        title,
        description: firstNonEmpty(str(rec.description), str(rec.detail), str(rec.body)) ?? "",
        ...opt("icon", optStr(rec.icon) ?? optStr(rec.emoji))
      };
    })
    .filter((f): f is SiteFeature => f !== undefined);
  return capped(out, MAX_FEATURES, "cards of a feature section", cut);
}

function coerceGallery(raw: unknown, cut: string[]): SiteGalleryItem[] {
  const arr = Array.isArray(raw) ? raw : [];
  const out = arr.map((g): SiteGalleryItem => {
    const rec = isRecord(g) ? g : { title: typeof g === "string" ? g : undefined };
    return {
      ...opt("title", optStr(rec.title) ?? optStr(rec.name) ?? optStr(rec.label)),
      ...opt("caption", optStr(rec.caption) ?? optStr(rec.description))
    };
  });
  return out.length > 0 ? capped(out, MAX_GALLERY_ITEMS, "gallery tiles", cut) : [{ title: "Gallery" }];
}

function coerceTextBlocks(raw: unknown, cut: string[]): SiteTextBlock[] {
  if (typeof raw === "string") return [{ body: raw }];
  const arr = Array.isArray(raw) ? raw : [];
  const out = arr
    .map((b): SiteTextBlock | undefined => {
      if (typeof b === "string") return b.trim().length > 0 ? { body: b } : undefined;
      const rec = isRecord(b) ? b : {};
      const body = firstNonEmpty(str(rec.body), str(rec.text), str(rec.content));
      if (body === undefined) return undefined;
      return { ...opt("heading", optStr(rec.heading) ?? optStr(rec.title)), body };
    })
    .filter((b): b is SiteTextBlock => b !== undefined);
  return out.length > 0 ? capped(out, MAX_TEXT_BLOCKS, "text blocks of a section", cut) : [{ body: "" }];
}

function coerceFooter(raw: Record<string, unknown>, cut: string[]): Extract<SiteSection, { kind: "footer" }> {
  const columns = (Array.isArray(raw.columns) ? raw.columns : [])
    .map((c): SiteFooterColumn | undefined => {
      const rec = isRecord(c) ? c : {};
      const links = coerceLinks(rec.links ?? rec.items);
      if (links.length === 0) return undefined;
      return { ...opt("heading", optStr(rec.heading) ?? optStr(rec.title)), links };
    })
    .filter((c): c is SiteFooterColumn => c !== undefined);
  return {
    kind: "footer",
    ...opt("brand", optStr(raw.brand) ?? optStr(raw.name)),
    ...opt("tagline", optStr(raw.tagline) ?? optStr(raw.description)),
    ...(columns.length > 0 ? { columns: capped(columns, MAX_FOOTER_COLUMNS, "footer columns", cut) } : {}),
    ...opt("copyright", optStr(raw.copyright))
  };
}

function defaultHero(name: string, tagline: string | undefined): Extract<SiteSection, { kind: "hero" }> {
  return {
    kind: "hero",
    headline: name,
    ...(tagline !== undefined ? { subhead: tagline } : {}),
    primaryCta: { label: "Get started", href: "#" },
    secondaryCta: { label: "Learn more", href: "#" }
  };
}

function defaultFooter(name: string, tagline: string | undefined): Extract<SiteSection, { kind: "footer" }> {
  return {
    kind: "footer",
    brand: name,
    ...(tagline !== undefined ? { tagline } : {}),
    copyright: `© ${name}`
  };
}

// --- nav --------------------------------------------------------------------

function normalizeNav(raw: unknown, pages: SitePage[], cut: string[]): SiteNavItem[] {
  const provided = coerceLinks(raw)
    .filter((l): l is SiteNavItem => l.href !== undefined && l.href.length > 0)
    .map((l) => ({ label: l.label, href: l.href! }));
  if (provided.length > 0) return capped(provided, MAX_NAV_ITEMS, "links of the navigation", cut);
  return deriveNav(pages);
}

/** Build a nav bar when the model omitted one: page routes for a multi-page site, anchors for a single page. */
function deriveNav(pages: SitePage[]): SiteNavItem[] {
  if (pages.length > 1) {
    return pages.slice(0, MAX_NAV_ITEMS).map((p) => ({ label: p.title ?? prettifyPath(p.path), href: `#${p.path}` }));
  }
  const home = pages[0]!;
  const items: SiteNavItem[] = [];
  home.sections.forEach((section, index) => {
    if (section.kind === "hero" || section.kind === "footer") return;
    const label = navLabelFor(section);
    if (label !== undefined) items.push({ label, href: `#${sectionDomId(0, index)}` });
  });
  return items.slice(0, MAX_NAV_ITEMS);
}

function navLabelFor(section: SiteSection): string | undefined {
  switch (section.kind) {
    case "features":
      return section.title ?? "Features";
    case "gallery":
      return section.title ?? "Gallery";
    case "cta":
      return section.title.length <= 18 ? section.title : "Contact";
    case "text":
      return section.title;
    default:
      return undefined;
  }
}

// --- shared coercers --------------------------------------------------------

function coerceLink(raw: unknown): SiteLink | undefined {
  if (typeof raw === "string") return raw.trim().length > 0 ? { label: raw.trim(), href: "#" } : undefined;
  if (!isRecord(raw)) return undefined;
  const label = firstNonEmpty(str(raw.label), str(raw.text), str(raw.title));
  if (label === undefined) return undefined;
  return { label, href: optStr(raw.href) ?? optStr(raw.url) ?? "#" };
}

function coerceLinks(raw: unknown): SiteLink[] {
  const arr = Array.isArray(raw) ? raw : [];
  return arr.map(coerceLink).filter((l): l is SiteLink => l !== undefined);
}

function coerceStringList(raw: unknown, max: number, what: string, cut: string[]): readonly string[] | undefined {
  const arr = Array.isArray(raw) ? raw : [];
  const out = arr.map((s) => (typeof s === "string" ? s.trim() : "")).filter((s) => s.length > 0);
  return out.length > 0 ? capped(out, max, what, cut) : undefined;
}

function buildMetadata(ctx: NormalizeSiteContext, obj: Record<string, unknown>): SiteSpec["metadata"] {
  const meta = isRecord(obj.metadata) ? obj.metadata : {};
  const prompt = ctx.input?.prompt ?? optStr(meta.prompt);
  const generator = ctx.generator ?? optStr(meta.generator);
  if (prompt === undefined && generator === undefined) return undefined;
  return { ...(prompt !== undefined ? { prompt } : {}), ...(generator !== undefined ? { generator } : {}) };
}

// --- primitives -------------------------------------------------------------

function normalizePath(raw: string | undefined, index: number): string {
  const slug = (raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9/]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/^\/+/, "");
  return slug.length > 0 ? `/${slug}` : `/page-${index}`;
}

function prettifyPath(path: string): string {
  if (path === "/") return "Home";
  const last = path.replace(/^\/+|\/+$/g, "").split("/").pop() ?? path;
  return last.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) || "Page";
}

function opt<K extends string, V>(key: K, value: V | undefined): Record<K, V> | Record<string, never> {
  return value !== undefined ? ({ [key]: value } as Record<K, V>) : {};
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function optStr(value: unknown): string | undefined {
  return str(value);
}

function firstNonEmpty(...values: (string | undefined)[]): string | undefined {
  for (const v of values) if (v !== undefined) return v;
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
