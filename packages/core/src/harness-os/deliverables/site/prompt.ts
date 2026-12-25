/**
 * @module harness-os/deliverables/site/prompt
 *
 * The site-generation prompt. It steers the house model (Gemini) to emit a STRUCTURED website as strict JSON
 * that matches the {@link SiteSpec} shape — a hero, feature grid, gallery, CTA band, prose, and a footer —
 * rather than a wall of HTML. The normalizer (`./normalize.ts`) is the safety net that repairs any drift, so
 * this prompt optimizes for good copy around the given facts, not perfect schema compliance.
 */

import { BUSINESS_RULE, EXAMPLE_RULE, FACTS_RULE, factsTurn } from "../facts.js";
import { SITE_PALETTE_PRESETS } from "./themes.js";
import type { SiteGenerationInput } from "./types.js";

/** The system instruction: role, the exact JSON contract, and the design bar. */
export function siteSystemPrompt(): string {
  return [
    "You are Omega's web design engine. You design and write complete, production-grade marketing websites.",
    "You return a SINGLE JSON object and NOTHING else — no markdown fence, no commentary before or after.",
    "",
    "The JSON object has this exact shape:",
    "{",
    '  "name": string,                       // the site / brand name (short)',
    '  "tagline": string,                    // one-line positioning',
    '  "theme": { "preset": string, "mode": "dark" | "light" },',
    `                                        // preset is one of: ${SITE_PALETTE_PRESETS.join(", ")}`,
    '  "nav": [ { "label": string, "href": string } ],   // 3-5 items; href is "#" and the "id" of a section, like "#features"',
    '  "pages": [ { "path": "/", "sections": Section[] } ]  // usually ONE page at path "/"',
    "}",
    "",
    "Each Section is one of these shapes (set \"kind\" accordingly). Every section also has",
    '  "id": string   // its name for links: one or two lower-case words like "features" or "opening-hours", used once',
    '  hero:     { "kind": "hero", "eyebrow"?: string, "headline": string, "subhead": string,',
    '              "primaryCta": { "label": string, "href": string }, "secondaryCta"?: {...},',
    '              "highlights"?: string[] }   // up to 3 short chips',
    '  features: { "kind": "features", "title": string, "subtitle"?: string,',
    '              "features": [ { "icon": string /* one emoji */, "title": string, "description": string } ] }',
    '  gallery:  { "kind": "gallery", "title": string, "subtitle"?: string,',
    '              "items": [ { "title": string, "caption": string } ] }  // tiles render as styled cards',
    '  cta:      { "kind": "cta", "title": string, "subtitle"?: string, "cta": { "label": string, "href": string } }',
    '  text:     { "kind": "text", "title"?: string, "blocks": [ { "heading"?: string, "body": string } ] }',
    '  footer:   { "kind": "footer", "brand": string, "tagline"?: string,',
    '              "columns"?: [ { "heading": string, "links": [ { "label": string, "href": string } ] } ],',
    '              "copyright": string }',
    "",
    "Design rules — this is a real, shippable site, not an outline:",
    "- The home page's FIRST section is a \"hero\" and its LAST section is a \"footer\".",
    "- Between them use a VARIETY of sections: a \"features\" grid (up to 9 cards, each with a fitting emoji icon),",
    "  and where the topic fits a \"gallery\", a prose \"text\" block, and a \"cta\" band. Do not repeat one kind.",
    "- Write finished copy, without fillers like \"Lorem\" or \"Your text here\".",
    "- Headlines are benefit-led and human, not labels: \"Your new favorite morning\" beats \"Coffee\".",
    "- Feature descriptions are one tight sentence. Gallery captions are a few words.",
    "- Pick a \"theme.preset\" whose mood matches the brief (warm food/hospitality → sunset; SaaS/product →",
    "  aurora or slate; craft/wellness → forest; creative/events → grape; editorial/agency → mono).",
    "- Every link inside the site (nav, buttons, footer) is \"#\" and the \"id\" of a section you include (e.g.",
    "  \"#features\", \"#gallery\", \"#contact\"), or \"#/path\" for another page. Never link to a section that is not there.",
    "",
    FACTS_RULE,
    BUSINESS_RULE,
    EXAMPLE_RULE
  ].join("\n");
}

/** The user turn: the concrete brief, folded with the caller's style/scale hints. */
export function siteUserPrompt(input: SiteGenerationInput): string {
  const lines: string[] = [`Design a website for: ${input.prompt.trim()}`];
  lines.push("");
  const pages = clampPageCount(input.pageCount);
  lines.push(
    pages > 1
      ? `Produce ${pages} pages (home at path "/", plus others); each page is a full set of sections.`
      : "Produce a single landing page at path \"/\"."
  );
  if (input.style !== undefined && input.style.trim().length > 0) {
    lines.push(`Tone / style: ${input.style.trim()}.`);
  }
  if (input.preset !== undefined) {
    lines.push(`Prefer the "${input.preset}" visual theme.`);
  }
  if (input.mode !== undefined) {
    lines.push(`Prefer a ${input.mode} appearance.`);
  }
  lines.push(...factsTurn(input));
  lines.push("");
  lines.push("Return ONLY the JSON object.");
  return lines.join("\n");
}

/** Clamp a requested page count to the site's real bounds (default 1 — most briefs are one rich page). */
export function clampPageCount(pageCount: number | undefined): number {
  if (typeof pageCount !== "number" || !Number.isFinite(pageCount)) return 1;
  return Math.min(6, Math.max(1, Math.round(pageCount)));
}
