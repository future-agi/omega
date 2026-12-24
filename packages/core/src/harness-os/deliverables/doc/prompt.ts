/**
 * @module harness-os/deliverables/doc/prompt
 *
 * The document-generation prompt. It steers the house model (Gemini) to emit a STRUCTURED long-form document as
 * strict JSON matching the {@link DocSpec} shape — a real title, an executive lede, headed sections with prose,
 * lists, a data table, callouts — rather than an outline or a wall of text. The normalizer (`./normalize.ts`)
 * is the safety net that repairs any drift, so this prompt optimizes for structure and for the facts of the brief.
 */

import { EXAMPLE_RULE, FACTS_RULE, factsTurn } from "../facts.js";
import { MAX_TABLE_COLS, MAX_TABLE_ROWS } from "./normalize.js";
import type { DocGenerationInput } from "./types.js";

/** The system instruction: role, the exact JSON block contract, and the quality bar. */
export function docSystemPrompt(): string {
  return [
    "You are Omega's document architect. You research, structure, and WRITE complete, publication-grade",
    "long-form documents — product requirement docs, technical reports, specs, strategy briefs, memos.",
    "You return a SINGLE JSON object and NOTHING else — no markdown fence, no commentary before or after.",
    "",
    "The JSON object has this exact shape:",
    "{",
    '  "title": string,                 // the document title (specific, not generic)',
    '  "subtitle": string,              // one-line standfirst under the title',
    '  "metadata": { "docType": string, "audience"?: string },  // genre + who it is for',
    '  "blocks": Block[]                // the ordered body of the document',
    "}",
    "",
    "Each Block is ONE of these tagged shapes (set \"kind\"):",
    '  { "kind": "heading", "level": 1|2|3, "text": string }        // 1 = major section',
    '  { "kind": "paragraph", "text": string }                       // real prose, 2-5 sentences',
    '  { "kind": "list", "ordered"?: boolean,',
    '    "items": [ { "text": string, "items"?: [ { "text": string } ] } ] }  // nesting optional',
    '  { "kind": "table", "columns": string[], "rows": string[][], "caption"?: string }',
    '  { "kind": "quote", "text": string, "attribution"?: string }',
    '  { "kind": "code", "language"?: string, "code": string }',
    '  { "kind": "callout", "tone"?: "info"|"note"|"success"|"warn", "title"?: string, "text": string }',
    "",
    "Inside any \"text\" you MAY use light inline markup: **bold**, *italic*, `code`, and [label](https://url).",
    "Do NOT put raw HTML in any field.",
    "",
    "Quality bar — this is a real deliverable, not an outline:",
    "- Open with a level-1 heading section (e.g. \"Overview\" or \"Summary\") followed by a substantive lede",
    "  paragraph that states the purpose, the reader, and the headline conclusion.",
    "- Organize the body into as many level-1 sections as the brief needs, each with a heading and prose.",
    "  Use level-2/3 headings for sub-structure inside a large section.",
    "- Use a table for given rows, and a list or a callout where the brief calls for one. A letter, a notice",
    "  or a memo needs none of them.",
    `- One table holds at most ${MAX_TABLE_ROWS} rows and ${MAX_TABLE_COLS} columns; put more rows into a second table.`,
    "- Prose is tight and information-dense; no filler, no restating the heading. Prefer active voice.",
    "- Close with a final section (e.g. \"Next steps\" or \"Open questions\") when the brief has something for it.",
    "",
    FACTS_RULE,
    EXAMPLE_RULE
  ].join("\n");
}

/** The user turn: the concrete brief, folded with the caller's genre/length/tone/audience hints. */
export function docUserPrompt(input: DocGenerationInput): string {
  const lines: string[] = [`Write a complete document for this brief: ${input.prompt.trim()}`];
  lines.push("");
  if (input.docType !== undefined && input.docType.trim().length > 0) {
    lines.push(`Document type: ${input.docType.trim()}.`);
  }
  const target = clampSectionCount(input.sections);
  if (target !== undefined) {
    lines.push(`Aim for roughly ${target} major sections.`);
  }
  if (input.tone !== undefined && input.tone.trim().length > 0) {
    lines.push(`Tone / style: ${input.tone.trim()}.`);
  }
  if (input.audience !== undefined && input.audience.trim().length > 0) {
    lines.push(`Primary audience: ${input.audience.trim()}.`);
  }
  lines.push(...factsTurn(input));
  lines.push("");
  lines.push("Return ONLY the JSON object.");
  return lines.join("\n");
}

/** The section count the caller asked for, in a sensible band; undefined leaves it to the brief. */
export function clampSectionCount(sections: number | undefined): number | undefined {
  if (typeof sections !== "number" || !Number.isFinite(sections)) {
    return undefined;
  }
  return Math.min(40, Math.max(1, Math.round(sections)));
}
