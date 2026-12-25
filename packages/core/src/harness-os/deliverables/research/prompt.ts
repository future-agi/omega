/**
 * @module harness-os/deliverables/research/prompt
 *
 * The research-generation prompt. It steers the house model (Gemini) to emit a STRUCTURED, deep, cited research
 * report as strict JSON matching the {@link ResearchSpec} shape — a real title, the research question, an
 * executive summary, thematic sections, and findings that pair a specific claim with supporting detail AND the
 * sources that back it — rather than an outline or an uncited essay. The normalizer (`./normalize.ts`) is the
 * safety net that repairs any drift and consolidates sources, so this prompt optimizes for structure, grounded
 * claims, and citations of the sources that were given.
 */

import { EXAMPLE_RULE, FACTS_RULE, factsTurn } from "../facts.js";
import { MAX_SECTIONS, SOURCE_TEXT_TITLE } from "./normalize.js";
import type { ResearchGenerationInput } from "./types.js";

/** The system instruction: role, the exact JSON contract, and the quality bar for a deep cited report. */
export function researchSystemPrompt(): string {
  return [
    "You are Omega's research analyst. You investigate a question across many angles and WRITE a complete,",
    "citation-grounded deep-research report — the kind an analyst hands to a decision-maker. You are thorough,",
    "specific, and skeptical: every material claim is backed by a source that was given to you.",
    "You return a SINGLE JSON object and NOTHING else — no markdown fence, no commentary before or after.",
    "",
    "The JSON object has this exact shape:",
    "{",
    '  "title": string,        // the report title (specific, not generic)',
    '  "question": string,     // the research question the report answers, as one clear sentence',
    '  "summary": string,      // the executive summary: 3-6 sentences stating the headline findings + conclusion',
    '  "sections": [           // the thematic body — one section per theme/dimension of the question',
    "    {",
    '      "heading": string,  // the theme (e.g. "Market structure", "Technical approaches", "Adoption drivers")',
    '      "summary": string,  // 1-2 sentences framing what this section establishes (optional but preferred)',
    '      "findings": [       // the concrete findings under this theme',
    "        {",
    '          "claim": string,   // ONE specific, falsifiable assertion (not a topic label)',
    '          "detail": string,  // 2-4 sentences of supporting evidence, reasoning, and context',
    '          "sources": [ { "title": string, "url": string } ]  // the source(s) that back THIS claim',
    "        }",
    "      ]",
    "    }",
    "  ],",
    '  "sources": [ { "title": string, "url": string, "note": string } ]  // consolidated list (note = why it matters)',
    "}",
    "",
    "Inside any \"summary\"/\"detail\" text you MAY use light inline markup: **bold**, *italic*, `code`, and",
    "[label](https://url). Do NOT put raw HTML in any field.",
    "",
    "Quality bar — this is a real deep-research deliverable, not an outline or an essay:",
    "- Organize the body into as many thematic sections as the given facts need, each with its findings.",
    "- A finding's `claim` is a SPECIFIC assertion that the brief or the source text supports, never a vague",
    "  heading like \"There are many players\".",
    "- CITE only what was given: copy the title and the link of a source exactly as they stand in the brief or in",
    `  the source text. A fact from a text without a title or link has the source { "title": "${SOURCE_TEXT_TITLE}" }.`,
    "  Never name a source from memory: a finding without a given source has no \"sources\". Reuse a source",
    "  across findings when it backs both; the report consolidates and numbers them.",
    "- The `summary` is a true executive summary: it states the answer and the 3-4 most important findings up",
    "  front, so a reader who reads only it still gets the conclusion.",
    "- Be balanced and note tensions, tradeoffs, or contested points where they exist; do not cheerlead.",
    "- Write dense prose. No filler, no restating the heading, no meta-instructions.",
    "- Populate the top-level `sources` list with every distinct source you cited, each with a short `note`",
    "  on why it matters.",
    "",
    FACTS_RULE,
    EXAMPLE_RULE
  ].join("\n");
}

/** The user turn: the concrete brief, folded with the caller's focus/breadth/audience/depth hints. */
export function researchUserPrompt(input: ResearchGenerationInput): string {
  const lines: string[] = [`Research question / brief: ${input.prompt.trim()}`];
  lines.push("");
  if (input.focus !== undefined && input.focus.trim().length > 0) {
    lines.push(`Focus especially on: ${input.focus.trim()}.`);
  }
  const target = clampSectionCount(input.sections);
  if (target !== undefined) {
    lines.push(`Aim for roughly ${target} thematic sections.`);
  }
  if (input.audience !== undefined && input.audience.trim().length > 0) {
    lines.push(`Primary audience: ${input.audience.trim()}. Pitch the depth and framing for them.`);
  }
  if (input.depth !== undefined && input.depth.trim().length > 0) {
    lines.push(`Tone / stance: ${input.depth.trim()}.`);
  }
  lines.push(...factsTurn(input));
  lines.push("");
  lines.push("Cite the given source behind each claim, and consolidate them into the top-level sources list.");
  lines.push("Return ONLY the JSON object.");
  return lines.join("\n");
}

/** The section count the caller asked for, in a sensible band; undefined leaves it to the brief. */
export function clampSectionCount(sections: number | undefined): number | undefined {
  if (typeof sections !== "number" || !Number.isFinite(sections)) {
    return undefined;
  }
  return Math.min(MAX_SECTIONS, Math.max(1, Math.round(sections)));
}
