import type { JsonObject } from "@omega/core";

import type { CredentialSafeUrlProjection } from "./credential-safe-url.js";

export const OMEGA_BROWSER_LINKS_PROTOCOL = "omega-browser-links/v0" as const;
export const OMEGA_BROWSER_LINKS_MAX_FILTERS = 8;
export const OMEGA_BROWSER_LINKS_MAX_FILTER_CHARS = 200;
export const OMEGA_BROWSER_LINKS_DEFAULT_MAX_LINKS = 200;
export const OMEGA_BROWSER_LINKS_MAX_LINKS = 400;
export const OMEGA_BROWSER_LINKS_MAX_LABEL_CHARS = 120;
export const OMEGA_BROWSER_LINKS_MAX_SCANNED_ANCHORS = 20_000;

export interface OmegaBrowserLinksInput extends JsonObject {
  /** Case-insensitive filter terms matched against link text, aria-label, title, and href. */
  readonly containsAny?: string[];
  /** Defaults to true; hidden flyout/collapsed-menu links are the reason this tool exists. */
  readonly includeHidden?: boolean;
  /** Defaults to 200; clamped to 1..400. */
  readonly maxLinks?: number;
}

export type NormalizedBrowserLinksInput = {
  /** Lower-cased so the page-realm collector can match case-insensitively without locale calls. */
  readonly containsAny: string[];
  readonly includeHidden: boolean;
  readonly maxLinks: number;
};

export interface BrowserSiteLink extends JsonObject {
  readonly label: string;
  readonly href: string;
  /** True when the element fails the same visibility test browser_dom_query uses. */
  readonly hidden: boolean;
}

export type BrowserSiteLinksCollection = {
  readonly links: BrowserSiteLink[];
  readonly totalAnchors: number;
  readonly matchedLinks: number;
  readonly scanTruncated: boolean;
};

export interface OmegaBrowserLinksResult extends JsonObject {
  readonly protocol: typeof OMEGA_BROWSER_LINKS_PROTOCOL;
  readonly providerId: string;
  readonly url: string;
  readonly title: string;
  readonly links: BrowserSiteLink[];
  readonly totalAnchors: number;
  readonly returned: number;
  readonly truncated: boolean;
}

export function normalizeBrowserLinksInput(input: OmegaBrowserLinksInput): NormalizedBrowserLinksInput {
  const rawInput = input as Record<string, unknown>;

  const rawContainsAny = rawInput["containsAny"];
  let containsAny: string[] = [];
  if (rawContainsAny !== undefined) {
    if (!Array.isArray(rawContainsAny) || rawContainsAny.length < 1 || rawContainsAny.length > OMEGA_BROWSER_LINKS_MAX_FILTERS) {
      throw siteLinksError(`containsAny must contain between 1 and ${OMEGA_BROWSER_LINKS_MAX_FILTERS} filter terms when provided.`);
    }
    containsAny = rawContainsAny.map((rawTerm, index) => {
      if (typeof rawTerm !== "string") throw siteLinksError(`containsAny[${index}] must be a nonempty string.`);
      const term = rawTerm.replace(/\s+/gu, " ").trim();
      if (term.length === 0) throw siteLinksError(`containsAny[${index}] must be a nonempty string.`);
      if (term.length > OMEGA_BROWSER_LINKS_MAX_FILTER_CHARS) {
        throw siteLinksError(`containsAny[${index}] must be at most ${OMEGA_BROWSER_LINKS_MAX_FILTER_CHARS} characters.`);
      }
      return term.toLocaleLowerCase("en-US");
    });
  }

  const rawIncludeHidden = rawInput["includeHidden"];
  if (rawIncludeHidden !== undefined && typeof rawIncludeHidden !== "boolean") {
    throw siteLinksError("includeHidden must be a boolean when provided.");
  }

  const rawMaxLinks = rawInput["maxLinks"];
  if (rawMaxLinks !== undefined && (typeof rawMaxLinks !== "number" || !Number.isFinite(rawMaxLinks))) {
    throw siteLinksError("maxLinks must be a finite number when provided.");
  }
  const maxLinks = Math.min(
    OMEGA_BROWSER_LINKS_MAX_LINKS,
    Math.max(1, Math.trunc(rawMaxLinks ?? OMEGA_BROWSER_LINKS_DEFAULT_MAX_LINKS)),
  );

  return { containsAny, includeHidden: rawIncludeHidden ?? true, maxLinks };
}

/**
 * Runs in the page realm; keep every runtime dependency nested so Playwright can serialize it.
 * Collects every <a href> and [role=link][href] whether visible or hidden — flyout/collapsed
 * menus keep their real submenu links in the DOM but hidden until interaction, and this is the
 * only surface that exposes them. Credential safety: only hrefs (query-free, like the
 * browser_dom_query href projection) and text/aria-label/title/img-alt labels are read — never
 * input/form values, data-* payloads, or cookies.
 */
export function collectBrowserSiteLinks(
  input: NormalizedBrowserLinksInput,
  projectUrl: CredentialSafeUrlProjection
): BrowserSiteLinksCollection {
  const MAX_LABEL_CHARS = 120;
  const MAX_SCANNED_ANCHORS = 20_000;
  const FORM_VALUE_TAGS = ["INPUT", "TEXTAREA", "SELECT", "OPTION", "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"];

  const view = document.defaultView;
  if (view === null) throw new Error("browser_links cannot access the page window.");

  const isVisible = (element: Element): boolean => {
    if (!element.isConnected) return false;
    let current: Element | null = element;
    while (current !== null) {
      if (current.hasAttribute("hidden") || current.getAttribute("aria-hidden")?.toLowerCase() === "true") {
        return false;
      }
      if (current.tagName === "INPUT" && current.getAttribute("type")?.toLowerCase() === "hidden") return false;
      const style = view.getComputedStyle(current);
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
      if (style.opacity !== "" && Number.parseFloat(style.opacity) <= 0) return false;
      if (style.getPropertyValue("content-visibility") === "hidden") return false;
      current = current.parentElement;
    }
    try {
      return element.getClientRects().length > 0;
    } catch {
      return false;
    }
  };

  const normalized = (raw: string): string => raw.replace(/\s+/gu, " ").trim();

  // Deliberately NOT visibility-filtered inside the link: a hidden flyout link's own text is its
  // only navigational label. Form-value tags stay excluded so no typed values can leak.
  const linkText = (element: Element): string => {
    const pieces: string[] = [];
    const visit = (node: Node): void => {
      if (node.nodeType === 3) {
        pieces.push(node.nodeValue ?? "");
        return;
      }
      if (node.nodeType !== 1) return;
      const child = node as Element;
      if (FORM_VALUE_TAGS.includes(child.tagName)) return;
      pieces.push(" ");
      for (const grandchild of Array.from(child.childNodes)) visit(grandchild);
      pieces.push(" ");
    };
    for (const child of Array.from(element.childNodes)) visit(child);
    return normalized(pieces.join(""));
  };

  const resolvedHref = (element: Element): string | undefined => {
    const raw = element.getAttribute("href");
    if (raw === null) return undefined;
    const trimmed = raw.trim();
    // Fragment-only hrefs never navigate; javascript:/mailto:/etc. are not site structure.
    if (trimmed.length === 0 || trimmed.startsWith("#")) return undefined;
    // The provider's ONE credential-safe projection, injected by `evaluateWithUrlProjection`:
    // origin+path, query-free because queries can carry session tokens, and a malformed href
    // refused outright rather than resolved into a path that keeps its userinfo.
    return projectUrl(trimmed, document.baseURI);
  };

  const imgAlt = (element: Element): string => {
    for (const img of Array.from(element.querySelectorAll("img[alt]"))) {
      const alt = normalized(img.getAttribute("alt") ?? "");
      if (alt.length > 0) return alt;
    }
    return "";
  };

  const candidates = Array.from(document.querySelectorAll('a[href], [role="link"][href]'));
  const totalAnchors = candidates.length;
  const scanned = Math.min(totalAnchors, MAX_SCANNED_ANCHORS);

  type Entry = { label: string; href: string; hidden: boolean };
  const byIdentity = new Map<string, Entry>();
  for (let index = 0; index < scanned; index += 1) {
    const element = candidates[index]!;
    const href = resolvedHref(element);
    if (href === undefined) continue;
    const text = linkText(element);
    const aria = normalized(element.getAttribute("aria-label") ?? "");
    const title = normalized(element.getAttribute("title") ?? "");
    const fullLabel = text.length > 0 ? text : aria.length > 0 ? aria : title.length > 0 ? title : imgAlt(element);
    // A cut label ends in an ellipsis, so a cut inside a remembered value is still recognised and masked.
    const label = fullLabel.length > MAX_LABEL_CHARS ? `${fullLabel.slice(0, MAX_LABEL_CHARS - 3)}...` : fullLabel;
    const hidden = !isVisible(element);
    if (hidden && !input.includeHidden) continue;
    if (input.containsAny.length > 0) {
      const haystack = `${text} ${aria} ${title} ${href}`.toLowerCase();
      if (!input.containsAny.some((term) => haystack.includes(term))) continue;
    }
    const identity = `${href}\u0000${label}`;
    const existing = byIdentity.get(identity);
    if (existing === undefined) {
      byIdentity.set(identity, { label, href, hidden });
    } else if (existing.hidden && !hidden) {
      // A visible copy outranks a hidden duplicate.
      existing.hidden = false;
    }
  }

  // Stable sort keeps document order within each visibility class.
  const matched = Array.from(byIdentity.values()).sort((a, b) => Number(a.hidden) - Number(b.hidden));
  return {
    links: matched.slice(0, input.maxLinks).map((entry) => ({ ...entry })),
    totalAnchors,
    matchedLinks: matched.length,
    scanTruncated: scanned < totalAnchors,
  };
}

export function buildBrowserLinksResult(
  collection: BrowserSiteLinksCollection,
  metadata: { providerId: string; url: string; title: string },
): OmegaBrowserLinksResult {
  return {
    protocol: OMEGA_BROWSER_LINKS_PROTOCOL,
    providerId: metadata.providerId,
    url: metadata.url,
    title: metadata.title,
    links: collection.links,
    totalAnchors: collection.totalAnchors,
    returned: collection.links.length,
    truncated: collection.scanTruncated || collection.matchedLinks > collection.links.length,
  };
}

function siteLinksError(detail: string): Error {
  return new Error(`browser_links ${detail}`);
}
