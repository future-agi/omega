/**
 * @module harness-os/deliverables/sheet/render
 *
 * `renderSheetHtml` — a PURE function that turns a {@link SheetSpec} into ONE self-contained HTML file (inline
 * CSS + JS, no external dependency, no network). Purity is the load-bearing property: the rendered bytes are a
 * deterministic function of the spec, so the sheet's HTML hash is reproducible and verifiable by anyone holding
 * the spec — the provable edge over an opaque export.
 *
 * The table is rendered with formula-COMPUTED values (via the pure {@link evaluateSheet} engine) so it is a real,
 * populated spreadsheet even with JavaScript disabled; the inline script only adds sort / CSV export / theme /
 * print on top. All cell text originates from a model, so every value is HTML-escaped (untrusted by default).
 */

import { createHash } from "node:crypto";
import { notesHtml } from "../facts.js";
import { cellExportValue, formatCellDisplay } from "./format.js";
import { columnLetter, evaluateTabs, type EvaluatedCell, type EvaluatedSheet } from "./formula.js";
import { SHEET_STYLESHEET } from "./render-styles.js";
import { sheetClientScript } from "./render-script.js";
import type { SheetColumn, SheetSpec, SheetTab } from "./types.js";
import { fileSlug } from "../file-name.js";

/** Options for {@link renderSheetHtml}. */
export interface RenderSheetOptions {
  /** Initial theme. Omit ⇒ follow the viewer's `prefers-color-scheme`. */
  readonly theme?: "light" | "dark";
}

/** First-column labels that mark a roll-up row (emphasised). */
const TOTAL_ROW = /^\s*(grand\s+)?(total|totals|net|ending|closing|balance|runway|subtotal|sum)\b/i;

/** Render a sheet spec to a complete, standalone HTML document. Pure + deterministic. */
export function renderSheetHtml(spec: SheetSpec, options: RenderSheetOptions = {}): string {
  const specId = sheetContentHash(spec);
  const multi = spec.sheets.length > 1;
  const tabs = multi
    ? `<div class="tabs" role="tablist">${spec.sheets
        .map(
          (sheet, i) =>
            `<button class="tab" role="tab" data-panel="sheet-${i}" aria-selected="${i === 0}">${escapeHtml(sheet.name)}</button>`
        )
        .join("")}</div>`
    : "";
  const panels = evaluateTabs(spec).map((evaluated, i) => renderPanel(spec.sheets[i]!, evaluated, i, i === 0)).join("\n");
  const themeAttr = options.theme !== undefined ? ` data-theme="${options.theme}"` : "";
  const generator = spec.metadata?.generator ?? "omega-sheet";

  return `<!doctype html>
<html lang="en"${themeAttr}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(spec.title)}</title>
<meta name="generator" content="omega-sheet/v1">
<style>${SHEET_STYLESHEET}</style>
</head>
<body>
<div class="wrap">
<header class="sheet-head">
  <div class="titles">
    <h1>${escapeHtml(spec.title)}</h1>
    ${spec.subtitle !== undefined ? `<p class="subtitle">${escapeHtml(spec.subtitle)}</p>` : ""}${notesHtml(spec)}
  </div>
  <div class="toolbar">
    <button class="tb" data-act="csv" title="Download the visible sheet as CSV">⬇ CSV</button>
    <button class="tb" data-act="print" title="Print / save as PDF">⎙ Print</button>
    <button class="tb" data-act="theme" title="Toggle light / dark">◑ Theme</button>
  </div>
</header>
${tabs}
${panels}
<footer class="prov">
  <span class="dot"></span>
  <span>Reproducible spreadsheet · content id <code>${escapeHtml(specId)}</code> · ${escapeHtml(generator)}</span>
</footer>
</div>
<script>${sheetClientScript()}</script>
</body>
</html>`;
}

/** Content hash of the canonical spec bytes — the sheet's provable identity, shown in the footer. */
export function sheetContentHash(spec: SheetSpec): string {
  const hex = createHash("sha256").update(canonicalizeSheetSpec(spec)).digest("hex");
  return `sha256-${hex.slice(0, 16)}`;
}

/** Canonical, deterministic serialization of a spec (2-space pretty JSON; normalize fixes field order). */
export function canonicalizeSheetSpec(spec: SheetSpec): string {
  return JSON.stringify(spec, null, 2);
}

/** Render one sheet as a labelled panel wrapping a scrollable computed table. */
function renderPanel(sheet: SheetTab, evaluated: EvaluatedSheet, index: number, active: boolean): string {
  const headers = sheet.columns
    .map((col) => `<th data-h="${escapeAttr(col.header)}" title="${escapeAttr(columnTypeLabel(col))}">${escapeHtml(col.header)}<span class="arrow"></span></th>`)
    .join("");
  const body = evaluated.rows
    .map((row, r) => renderRow(row, r, evaluated.columns))
    .join("");
  const note = [...(sheet.note !== undefined ? [sheet.note] : []), ...evaluated.notes, ...evaluated.doubts]
    .map((text) => `<p class="note">${escapeHtml(text)}</p>`)
    .join("\n  ");
  return `<section class="sheet-panel${active ? " active" : ""}" id="sheet-${index}" data-name="${escapeAttr(sheet.name)}" data-file="${escapeAttr(fileSlug(sheet.name, "sheet"))}" role="tabpanel">
  <div class="grid-scroll">
    <table>
      <thead><tr><th class="rowhdr" title="Header is row 1">1</th>${headers}</tr></thead>
      <tbody>${body}</tbody>
    </table>
  </div>
  ${note}
</section>`;
}

/** Render one data row; data cell r → spreadsheet row r+2 (header is row 1). */
function renderRow(row: readonly EvaluatedCell[], r: number, columns: readonly SheetColumn[]): string {
  const label = firstText(row);
  const isTotal = TOTAL_ROW.test(label);
  const cells = row.map((cell, c) => renderCell(cell, c, r, columns[c])).join("");
  return `<tr${isTotal ? ' class="total"' : ""}><td class="rownum">${r + 2}</td>${cells}</tr>`;
}

/** Render one computed cell with sort/export data-attributes + formula/error affordances. */
function renderCell(cell: EvaluatedCell, c: number, r: number, column: SheetColumn | undefined): string {
  const display = formatCellDisplay(cell, column);
  const classes: string[] = [];
  if (cell.numeric) classes.push("num");
  if (cell.numeric && typeof cell.value === "number" && cell.value < 0) classes.push("neg");
  if (cell.error !== undefined) classes.push("err");
  if (cell.formula !== undefined) classes.push("formula");
  const sortNumber = cell.date?.serial ?? (typeof cell.value === "number" ? cell.value : undefined);
  const attrs = [
    `data-r="${r}"`,
    `data-c="${c}"`,
    `data-v="${escapeAttr(sortNumber !== undefined ? String(sortNumber) : display.toLowerCase())}"`,
    sortNumber !== undefined ? 'data-num="1"' : "",
    `data-export="${escapeAttr(cellExportValue(cell))}"`,
    classes.length > 0 ? `class="${classes.join(" ")}"` : ""
  ].filter((a) => a.length > 0);
  if (cell.formula !== undefined) {
    const cellAddr = `${columnLetter(c)}${r + 2}`;
    const hint = cell.uncomputed === true ? "  is calculated when a spreadsheet program opens the file" : "";
    const tip = escapeAttr(`${cellAddr}  =${cell.formula}${hint}`);
    return `<td ${attrs.join(" ")} title="${tip}">${escapeHtml(display)}<span class="fx" aria-hidden="true">ƒ</span></td>`;
  }
  return `<td ${attrs.join(" ")}>${escapeHtml(display)}</td>`;
}

function columnTypeLabel(col: SheetColumn): string {
  const bits: string[] = [col.type];
  if (col.unit !== undefined) bits.push(`unit ${col.unit}`);
  return bits.join(" · ");
}

function firstText(row: readonly EvaluatedCell[]): string {
  const first = row[0];
  if (first === undefined || first.value === null) return "";
  return typeof first.value === "string" ? first.value : String(first.value);
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => HTML_ENTITIES[ch] ?? ch);
}

function escapeAttr(text: string): string {
  return escapeHtml(text);
}

const HTML_ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;"
};
