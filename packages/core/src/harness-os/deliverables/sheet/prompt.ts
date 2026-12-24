/**
 * @module harness-os/deliverables/sheet/prompt
 *
 * The system + user prompts that steer the house model to emit a strict-JSON {@link SheetSpec} — a REAL data
 * spreadsheet with typed columns, populated rows, and LIVE `"="` formulas (A1-addressed) so totals/derivations
 * are computed, not guessed. The schema + a worked example are in the system prompt; the brief is the user turn.
 */

import { EXAMPLE_RULE, FACTS_RULE, factsTurn } from "../facts.js";
import { MAX_COLUMNS, MAX_ROWS, MAX_SHEETS } from "./normalize.js";
import type { SheetGenerationInput } from "./types.js";

/** The strict-JSON contract + formula rules + a worked financial-model example. */
export function sheetSystemPrompt(): string {
  return `You are Omega's spreadsheet engine. Turn the user's brief into ONE workbook as STRICT JSON — no prose,
no markdown, no code fence. Output a single JSON object matching this shape:

{
  "title": string,
  "subtitle": string,                     // optional one-line description of what the workbook models
  "sheets": [
    {
      "name": string,                     // tab name
      "columns": [                        // up to ${MAX_COLUMNS} columns
        { "header": string, "type": "text"|"number"|"currency"|"percent"|"date"|"formula", "decimals"?: number, "unit"?: string }
      ],
      "rows": [ [cell, cell, ...], ... ], // every given row, up to ${MAX_ROWS}; one cell per column, in order
      "note": string                      // optional assumptions/caption
    }
  ]
}

CELLS:
- A cell is a number, a string, a boolean, or null.
- A cell that is a STRING beginning with "=" is a LIVE FORMULA evaluated against the grid.

FORMULAS (this is what makes it a real spreadsheet — USE THEM for every total/derived value):
- A1 addressing: the HEADER is row 1, so the FIRST data row is row 2. If a sheet has N data rows, the LAST
  data row is row N+1. Column A is the first column; if a sheet has M columns, the last column letter is the
  Mth (A, B, C, …). ONLY reference cells that exist: a column letter within your M columns AND a row between 2
  and N+1. Never reference a column letter past your last column or a row past your last data row.
- Reference cells (B2, C5) and ranges INSIDE one column or one row (B2:B13, or B2:D2). Use + - * / ^,
  parentheses, and a trailing % (e.g. =B2*5%).
- Use ONLY these functions — no others exist in this engine: SUM, AVERAGE, MIN, MAX, COUNT, PRODUCT, ROUND, ABS.
  Do NOT use IF, IFERROR, VLOOKUP, XLOOKUP, INDEX, MATCH, NPV, IRR, PMT, POWER, SQRT, CONCAT, or any function
  not in that list — express the logic with the allowed functions and arithmetic instead.
- Write PLAIN A1 refs only: never absolute refs with "$" (write B2, not $B$2), never another sheet's cells
  (no "Name!B2"). A range used as a total MUST be inside a function, e.g. =SUM(B2:B13) — never a bare "=B2:B13".
- Never divide by a cell that can be 0 or blank (that is an error) — only divide by a cell you populate with a
  non-zero number. Put roll-ups in a real "Total"/"Net"/"Ending" row and derive dependent columns cell-by-cell
  (e.g. cumulative = previous cell + this month); never hardcode a number you could compute.

RULES:
- A numeric column holds numbers or formulas, not strings; a number that was not given is null.
- Every formula must reference only cells that exist in ITS OWN sheet and use only the allowed functions, so it
  computes to a number (no #ERR!, #NAME?, #REF!, #VALUE!, #DIV/0!).
- Prefer ONE well-built sheet unless the brief clearly needs more tabs (cap ${MAX_SHEETS}).
- Return ONLY the JSON object.

${FACTS_RULE}
${EXAMPLE_RULE}

WORKED EXAMPLE (shape only: never copy its names or values):
{
  "title": "SaaS 12-Month Model",
  "subtitle": "MRR growth, costs, and runway",
  "sheets": [{
    "name": "Model",
    "columns": [
      { "header": "Month", "type": "text" },
      { "header": "New MRR", "type": "currency", "unit": "$" },
      { "header": "Churn", "type": "currency", "unit": "$" },
      { "header": "Ending MRR", "type": "currency", "unit": "$" },
      { "header": "Costs", "type": "currency", "unit": "$" },
      { "header": "Net Cash", "type": "currency", "unit": "$" }
    ],
    "rows": [
      ["Jan", 8000, 500, "=B2-C2", 12000, "=D2-E2"],
      ["Feb", 9000, 600, "=D2+B3-C3", 12500, "=D3-E3"],
      ["Mar", 10500, 700, "=D3+B4-C4", 13000, "=D4-E4"],
      ["Total", "=SUM(B2:B4)", "=SUM(C2:C4)", "=D4", "=SUM(E2:E4)", "=SUM(F2:F4)"]
    ],
    "note": "Ending MRR compounds prior month; Net Cash = Ending MRR - Costs."
  }]
}`;
}

/** Fold the brief + optional genre/size hints into the user turn. */
export function sheetUserPrompt(input: SheetGenerationInput): string {
  const parts = [`Brief: ${input.prompt.trim()}`];
  if (input.sheetType !== undefined && input.sheetType.trim().length > 0) {
    parts.push(`Preferred kind: ${input.sheetType.trim()}.`);
  }
  // The rows of a source text are the rows of the sheet, so a wished number counts only without one.
  if (typeof input.rows === "number" && Number.isFinite(input.rows) && input.source === undefined) {
    const target = Math.max(1, Math.min(MAX_ROWS, Math.floor(input.rows)));
    parts.push(`Aim for about ${target} data rows${input.example === true ? "" : ", but never make up a row to reach that number"}.`);
  }
  parts.push(...factsTurn(input));
  parts.push("Return only the JSON workbook object, with a live = formula for every total.");
  return parts.join("\n");
}
