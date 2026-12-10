/**
 * @module gates/redirects
 *
 * No published URL dies, and none lands on a hub (spec 2.1 rule 5, 2.10, 7.8). Reads
 * `docs/public-docs/site/published-slugs.json` (the slugs the last published site had; S1 writes
 * it) and `REDIRECTS` from `docs/public-docs/site/redirects.mjs` (old slug -> "new[#anchor]" or
 * `{ to, anchors }`).
 *
 *   published-slug-lost   a published slug that neither builds nor redirects.
 *   redirect-to-landing   a redirect whose target is a landing page (`type=landing`, the site index
 *                         or a section `index`), unless the old slug was itself a landing page
 *                         (published entry `{ "slug", "type": "landing" }`, or an `index` slug).
 *   redirects-unreadable  published-slugs.json or redirects.mjs cannot be read.
 *
 * published-slugs.json is an array of slugs, or of `{ "slug": ..., "type": ... }`, or an object
 * `{ "slugs": [...] }` of either. Without it the gate is skipped with a note; with `--release` a
 * missing file is a violation. Whether each target and anchor exists is the site build's check
 * (emit/redirect-stubs.mjs); this gate adds the two rules the build cannot know.
 */

import { pathToFileURL } from "node:url";
import path from "node:path";

export const PUBLISHED_SLUGS = "docs/public-docs/site/published-slugs.json";
export const REDIRECTS_MODULE = "docs/public-docs/site/redirects.mjs";

const isHubSlug = (slug) => slug === "index" || slug.endsWith("/index");

/** Published entries as `{ slug, landing }`, or `{ error }`. */
export function readPublished(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { error: `is not JSON (${error.message})` };
  }
  const list = Array.isArray(parsed) ? parsed : parsed?.slugs;
  if (!Array.isArray(list)) return { error: "must be an array of slugs, or { \"slugs\": [...] }" };
  const entries = [];
  for (const entry of list) {
    const slug = typeof entry === "string" ? entry : entry?.slug;
    if (typeof slug !== "string" || slug === "") return { error: `has an entry that is not a slug: ${JSON.stringify(entry)}` };
    entries.push({ slug, landing: isHubSlug(slug) || entry?.type === "landing" || entry?.landing === true });
  }
  return { entries };
}

export const gate = {
  name: "redirects",
  description: "every published slug builds or redirects; no redirect lands on a landing page",
  async check(context, report) {
    const text = context.readText(PUBLISHED_SLUGS);
    if (text === null) {
      if (context.release) report(PUBLISHED_SLUGS, 0, "redirects-unreadable", `${PUBLISHED_SLUGS} does not exist; a release build must prove no published URL is lost`, { key: "missing" });
      else context.note(`${PUBLISHED_SLUGS} does not exist yet; redirects check skipped`);
      return;
    }
    const published = readPublished(text);
    if (published.error) {
      report(PUBLISHED_SLUGS, 0, "redirects-unreadable", `${PUBLISHED_SLUGS} ${published.error}`, { key: "unreadable" });
      return;
    }
    let redirects = {};
    if (context.exists(REDIRECTS_MODULE)) {
      try {
        const module = await import(pathToFileURL(path.join(context.root, REDIRECTS_MODULE)).href);
        redirects = module.REDIRECTS ?? {};
      } catch (error) {
        report(REDIRECTS_MODULE, 0, "redirects-unreadable", `${REDIRECTS_MODULE} could not be loaded: ${error.message}`, { key: "unreadable" });
        return;
      }
    }
    if (redirects === null || typeof redirects !== "object" || Array.isArray(redirects)) {
      report(REDIRECTS_MODULE, 0, "redirects-unreadable", `${REDIRECTS_MODULE} must export REDIRECTS as an object (old slug -> target)`, { key: "unreadable" });
      return;
    }
    const wasLanding = new Map(published.entries.map((entry) => [entry.slug, entry.landing]));
    const source = context.readText(REDIRECTS_MODULE) ?? "";
    const lineOf = (from) => Math.max(0, source.split("\n").findIndex((line) => line.includes(JSON.stringify(from))));
    for (const entry of published.entries) {
      if (context.pageBySlug.has(entry.slug) || Object.hasOwn(redirects, entry.slug)) continue;
      report(PUBLISHED_SLUGS, 0, "published-slug-lost", `published slug \`${entry.slug}\` no longer builds and has no redirect; add an entry to ${REDIRECTS_MODULE} pointing at its most specific successor`, {
        key: entry.slug
      });
    }
    for (const [from, spec] of Object.entries(redirects)) {
      const targets = [typeof spec === "string" ? spec : spec?.to, ...Object.values((typeof spec === "object" && spec?.anchors) || {})];
      for (const target of targets) {
        if (typeof target !== "string") continue;
        const slug = target.split("#")[0] || (typeof spec === "object" ? String(spec.to ?? "").split("#")[0] : "");
        const page = context.pageBySlug.get(slug);
        const landing = isHubSlug(slug) || page?.meta?.values.type === "landing";
        if (!landing || wasLanding.get(from) || (!wasLanding.has(from) && isHubSlug(from))) continue;
        report(REDIRECTS_MODULE, lineOf(from), "redirect-to-landing", `redirect \`${from}\` -> \`${target}\` lands on a landing page; point it at the most specific successor page (spec 2.10)`, {
          key: `${from} -> ${target}`
        });
      }
    }
  }
};
