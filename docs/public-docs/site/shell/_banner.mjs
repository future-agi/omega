/**
 * @module shell/_banner
 *
 * The announcement bar above the header: one short sentence and an optional link.
 * Set `BANNER` to null to turn it off.
 *
 * A reader can dismiss it. The choice is stored under `omega-docs-banner` as the banner's
 * `id`, and the inline head script (shell/theme-init.mjs) hides a dismissed banner before
 * the first paint. Change `id` when the message changes, so everyone sees the new one.
 *
 * The link names candidate pages, first match wins, and is left out when none of them is
 * built: the link gate checks article links only, so the shell must not invent one.
 */

import { escapeHtml } from "../lib/html.mjs";
import { icon } from "./_icons.mjs";

export const BANNER = {
  id: "pre-release-1",
  text: "Pre-release: build from source.",
  link: { label: "Installation", pages: ["get-started/installation", "installation"] }
};

/**
 * @param {typeof BANNER | null} banner
 * @param {Set<string>} built  the slugs the site builds
 * @param {(slug: string) => string} href
 */
export function bannerHtml(banner, built, href) {
  if (!banner) return "";
  const target = banner.link?.pages.find((slug) => built.has(slug));
  const link = target ? ` <a href="${escapeHtml(href(target))}">${escapeHtml(banner.link.label)} →</a>` : "";
  return (
    `<div class="banner" role="region" aria-label="Announcement"><p>${escapeHtml(banner.text)}${link}</p>` +
    `<button class="banner-close" type="button" data-banner="${escapeHtml(banner.id)}" aria-label="Dismiss announcement">${icon("close")}</button></div>`
  );
}
