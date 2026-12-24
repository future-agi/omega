/**
 * @module harness-os/deck/prompt
 *
 * The deck-generation prompt. It steers the house model (Gemini) to emit a STRUCTURED deck as strict JSON that
 * matches the {@link DeckSpec} shape — a real cover, content slides with sections/columns/metrics/roadmap, and
 * a closing slide — rather than prose. The normalizer (`./normalize.ts`) is the safety net that repairs any
 * drift, so this prompt optimizes for depth and structure, not perfect schema compliance.
 */

import { EXAMPLE_RULE, FACTS_RULE, factsTurn } from "../facts.js";
import { DECK_PALETTE_PRESETS } from "./themes.js";
import { MAX_DECK_SLIDES, MIN_DECK_SLIDES } from "./normalize.js";
import type { DeckGenerationInput } from "./types.js";

/** The system instruction: role, the exact JSON contract, and the design bar. */
export function deckSystemPrompt(): string {
  return [
    "You are Omega's presentation architect. You design and write complete, board-grade slide decks.",
    "You return a SINGLE JSON object and NOTHING else — no markdown fence, no commentary before or after.",
    "",
    "The JSON object has this exact shape:",
    "{",
    '  "title": string,                      // the deck title (short, specific)',
    '  "subtitle": string,                   // one-line positioning under the title',
    '  "theme": { "preset": string, "mode": "dark" | "light" },',
    `                                        // preset is one of: ${DECK_PALETTE_PRESETS.join(", ")}`,
    '  "slides": Slide[]                     // the ordered deck',
    "}",
    "",
    "Each Slide is:",
    "{",
    '  "layout": "title" | "section" | "statement" | "bullets" | "two-column" | "metrics" | "roadmap" | "closing",',
    '  "title": string,',
    '  "subtitle"?: string,',
    '  "eyebrow"?: string,                   // a small kicker/section label above the title',
    '  "sections"?: [ { "heading"?: string, "bullets": [ { "emphasis"?: string, "text": string, "bold"?: boolean } ] } ],',
    '  "metrics"?: [ { "value": string, "label": string } ],   // for layout "metrics"',
    '  "roadmap"?: [ { "marker": string, "title": string, "detail"?: string } ], // for layout "roadmap"',
    '  "notes"?: string                      // speaker notes — what a presenter would SAY on this slide',
    "}",
    "",
    "Design rules — this is a real deliverable, not an outline:",
    "- The FIRST slide is layout \"title\" (the cover). The LAST slide is layout \"closing\" (a CTA / thank-you).",
    "- Use a VARIETY of layouts across the body. Use \"metrics\" only for given numbers (2-4 tiles) and \"roadmap\"",
    "  only for given phases (up to 6). Do not make every slide a plain bullet list.",
    "- Bullets are tight and concrete (max ~14 words). Prefer an \"emphasis\" lead-in label + \"text\" for scannable",
    "  points, e.g. { \"emphasis\": \"Problem\", \"text\": \"teams ship agents blind to failures\" }.",
    "- A \"two-column\" slide has EXACTLY two sections, each with a heading and up to 5 bullets.",
    "- A \"bullets\" slide has one section with up to 8 bullets, one bullet for each given row.",
    "- Every slide gets a one-to-three sentence \"notes\".",
    "- Titles are headlines, not labels: \"Observability is the missing layer\" beats \"Problem\".",
    `- A deck has as many slides as the brief needs, at most ${MAX_DECK_SLIDES}. Name rows that do not fit in \"leftOut\".`,
    "",
    FACTS_RULE,
    EXAMPLE_RULE
  ].join("\n");
}

/** The user turn: the concrete brief, folded with the caller's length/style/audience hints. */
export function deckUserPrompt(input: DeckGenerationInput): string {
  const target = clampTargetCount(input.slideCount);
  const lines: string[] = [`Create a presentation about: ${input.prompt.trim()}`];
  lines.push("");
  if (input.slideCount !== undefined) {
    lines.push(`Produce about ${target} slides total (including the cover and the closing).`);
  }
  if (input.style !== undefined && input.style.trim().length > 0) {
    lines.push(`Tone / style: ${input.style.trim()}.`);
  }
  if (input.audience !== undefined && input.audience.trim().length > 0) {
    lines.push(`Audience: ${input.audience.trim()}.`);
  }
  if (input.preset !== undefined) {
    lines.push(`Prefer the "${input.preset}" visual theme.`);
  }
  lines.push(...factsTurn(input));
  lines.push("");
  lines.push("Return ONLY the JSON object.");
  return lines.join("\n");
}

/** The target the prompt asks for, clamped to the deck's real bounds (with a sensible default). */
export function clampTargetCount(slideCount: number | undefined): number {
  if (typeof slideCount !== "number" || !Number.isFinite(slideCount)) {
    return 8;
  }
  return Math.min(MAX_DECK_SLIDES, Math.max(MIN_DECK_SLIDES, Math.round(slideCount)));
}
