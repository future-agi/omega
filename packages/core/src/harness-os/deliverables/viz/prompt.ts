/**
 * @module harness-os/deliverables/viz/prompt
 *
 * The viz-generation prompt. It steers the house model (Gemini) to emit a STRUCTURED dashboard as strict JSON
 * matching the {@link VizSpec} shape — headline KPIs plus charts of the given numbers with labeled axes —
 * rather than prose. The normalizer (`./normalize.ts`) repairs any drift, so this prompt optimizes for depth,
 * exact numbers, and the right chart form per question, not perfect schema compliance.
 */

import { EXAMPLE_RULE, FACTS_RULE, factsTurn } from "../facts.js";
import { MAX_CHARTS, MAX_POINTS } from "./normalize.js";
import type { VizGenerationInput } from "./types.js";

/** The system instruction: role, the exact JSON contract, and the data-viz bar. */
export function vizSystemPrompt(): string {
  return [
    "You are Omega's data-visualization architect. You turn a brief into a real, data-driven dashboard.",
    "You return a SINGLE JSON object and NOTHING else — no markdown fence, no commentary before or after.",
    "",
    "The JSON object has this exact shape:",
    "{",
    '  "title": string,                       // the dashboard title (short, specific)',
    '  "subtitle": string,                    // one-line framing of what the data shows',
    '  "source": string,                      // where the data comes from, only when that was given',
    '  "layout": { "columns": 1 | 2 },        // 2 for multi-chart dashboards',
    '  "kpis": [ { "label": string, "value": string, "delta": { "label": string, "direction": "up"|"down"|"flat", "good": boolean } } ],',
    '  "charts": [ Chart ]                     // as many as the data needs, at most 6',
    "}",
    "",
    "Each Chart is:",
    "{",
    '  "type": "bar" | "line" | "area" | "pie" | "scatter",',
    '  "title": string,',
    '  "subtitle"?: string,',
    '  "stacked"?: boolean,                    // for bar/area with multiple series',
    '  "span"?: 1 | 2,                         // 2 = full-width card (use for the primary time-series)',
    '  "axes": { "x": { "label": string }, "y": { "label": string, "format": "number"|"compact"|"currency"|"percent", "unit"?: string } },',
    '  "series": [ { "name": string, "points": [ { "x": string|number, "y": number } ] } ]',
    "}",
    "",
    "Data-viz rules — this is a real deliverable, not a sketch:",
    "- Every point is a given number. A value that was not given gets no point, never a zero or an estimate.",
    `- One series holds at most ${MAX_POINTS} points. A pie shows 8 slices; use a bar for more.`,
    "- Pick the form by the job: change-over-time => line or area; compare categories => bar; part-of-whole => pie",
    "  (ONE series whose points are the slices); correlation => scatter (numeric x AND y).",
    "- A bar/line/area comparing groups has 1-8 named series that share the SAME x categories (e.g. quarters).",
    "- Use \"currency\" format for money ($ revenue/ARR), \"percent\" for rates/margins, \"compact\" for large counts.",
    "- Up to 4 KPIs for the headline numbers. A delta stands there only when both values were given.",
    "- Give every axis a clear label. Keep series and category names short.",
    `- As many charts as the given data needs, at most ${MAX_CHARTS}; make the primary one span:2.`,
    "",
    FACTS_RULE,
    EXAMPLE_RULE
  ].join("\n");
}

/** The user turn: the concrete brief folded with the caller's style hint. */
export function vizUserPrompt(input: VizGenerationInput): string {
  const lines: string[] = [`Build a data dashboard for: ${input.prompt.trim()}`];
  lines.push("");
  if (input.style !== undefined && input.style.trim().length > 0) {
    lines.push(`Tone / emphasis: ${input.style.trim()}.`);
  }
  const cap = clampMaxCharts(input.maxCharts);
  lines.push(`Include up to ${cap} charts and up to 4 KPIs.`);
  lines.push(...factsTurn(input));
  lines.push("");
  lines.push("Return ONLY the JSON object.");
  return lines.join("\n");
}

/** Clamp the requested chart cap to the engine's sane range. */
export function clampMaxCharts(maxCharts: number | undefined): number {
  if (typeof maxCharts !== "number" || !Number.isFinite(maxCharts)) {
    return MAX_CHARTS;
  }
  return Math.min(MAX_CHARTS, Math.max(1, Math.round(maxCharts)));
}
