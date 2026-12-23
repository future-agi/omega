/**
 * @module harness-os/deliverables/app/prompt
 *
 * The app-generation prompt. It steers the house model (Gemini) to emit a STRUCTURED small web app as strict
 * JSON matching the {@link AppSpec} shape — ONE entity with a typed field model, which `./render.ts` turns
 * into a working CRUD application (list / add / edit / delete, browser-persisted) — rather than a wall of
 * HTML. The normalizer (`./normalize.ts`) is the safety net that repairs any drift, so this prompt optimizes
 * for a genuinely useful data model, not perfect schema compliance.
 */

import { EXAMPLE_RULE, FACTS_RULE, factsTurn } from "../facts.js";
import type { AppGenerationInput } from "./types.js";

/** The system instruction: role, the exact JSON contract, and the data-modeling bar. */
export function appSystemPrompt(): string {
  return [
    "You are Omega's app builder. You design small, genuinely useful CRUD web apps.",
    "You return a SINGLE JSON object and NOTHING else — no markdown fence, no commentary before or after.",
    "",
    "The JSON object has this exact shape:",
    "{",
    '  "title": string,                        // the app name (short)',
    '  "tagline"?: string,                     // one line on what it helps you do',
    '  "theme"?: { "accent"?: string, "mode"?: "dark" | "light" },   // accent is a hex color like "#4f46e5"',
    '  "entity": {',
    '    "singular": string,                   // one record, e.g. "Task"',
    '    "plural": string,                     // many records, e.g. "Tasks"',
    '    "fields": [ Field ]                   // 3-8 fields the user tracks per record',
    "  }",
    "}",
    "",
    "Each Field is:",
    '{ "name": string,        // storage key: lowercase a-z0-9_ (e.g. "due_date")',
    '  "label": string,       // human label shown in the UI (e.g. "Due date")',
    '  "type": "text" | "textarea" | "number" | "date" | "checkbox" | "select",',
    '  "options"?: string[],  // REQUIRED when type is "select": the choices',
    '  "required"?: boolean,  // the one or two fields a record is meaningless without',
    '  "inList"?: boolean }   // show as a column in the list view (pick the 2-4 most glanceable)',
    "",
    "Data-modeling rules — this is a real tool someone will use daily, not a demo skeleton:",
    "- Model the ONE entity the brief is really about (a habit tracker tracks Habits, an expense log tracks",
    "  Expenses). Add no second entity: the app manages exactly one collection well.",
    "- Choose field types honestly: quantities are \"number\", dates are \"date\", on/off flags are \"checkbox\",",
    "  a small fixed set of states/categories is a \"select\" with the given choices, everything else is \"text\"",
    "  (or \"textarea\" for long notes). A select without given choices has general ones (Open, Done).",
    "- Field names are stable lowercase snake_case keys; labels are natural human words.",
    "- Mark the primary identifying field (title/name) as required.",
    "- Keep it small: 3-8 fields. When the source text has a table, its columns are the fields, up to 12.",
    "- The app starts empty and the person types the records in. When records were given, say in \"leftOut\" that",
    "  they are not in the app. An empty app is complete: do not name records in \"missing\".",
    "",
    FACTS_RULE,
    EXAMPLE_RULE
  ].join("\n");
}

/** The user turn: the concrete brief, folded with the caller's appearance hints. */
export function appUserPrompt(input: AppGenerationInput): string {
  const lines: string[] = [`Build a small CRUD web app for: ${input.prompt.trim()}`];
  lines.push("");
  if (input.mode !== undefined) {
    lines.push(`Prefer a ${input.mode} appearance.`);
  }
  if (input.accent !== undefined && input.accent.trim().length > 0) {
    lines.push(`Prefer "${input.accent.trim()}" as the accent color.`);
  }
  lines.push(...factsTurn(input));
  lines.push("Return ONLY the JSON object.");
  return lines.join("\n");
}
