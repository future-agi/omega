/**
 * @module harness-os/deliverables/sheet/normalize
 *
 * Turn a loosely-shaped object (a model's JSON, or a caller-supplied draft) into a valid, well-formed,
 * deterministic {@link SheetSpec}. The model is capable but not schema-perfect, so this layer is the contract
 * boundary: it coerces column types, pads/truncates ragged rows to a rectangular grid, drops empty sheets,
 * clamps sizes, fills required fields, and preserves live `"="` formulas + A1 overrides verbatim.
 *
 * The output is deterministic given the same input object (no timestamps, no randomness), so a normalized spec
 * is stable to hash and content-address — the provable identity.
 */

import { capped, factsTitle, normalizeFacts, type DeliverableFactsInput } from "../facts.js";
import { repairSheetFormulas } from "./repair.js";
import type { CellValue, SheetColumn, SheetColumnType, SheetSpec, SheetSpecMetadata, SheetTab } from "./types.js";
import { SHEET_SPEC_VERSION } from "./types.js";

/** Clamp bounds — enough to be a real workbook, capped so a grid stays renderable. What they cut is named in `leftOut`. */
export const MAX_SHEETS = 50;
export const MAX_COLUMNS = 200;
export const MAX_ROWS = 10_000;
/** In all tabs together. A page this large has 60 MB, or 90 MB with formulas, and takes two to seven seconds to make, or twelve on a busy machine. */
export const MAX_CELLS = 500_000;

const COLUMN_TYPES: ReadonlySet<SheetColumnType> = new Set([
  "text",
  "number",
  "currency",
  "percent",
  "date",
  "formula"
]);

/** What {@link normalizeSheetSpec} knows next to the raw object. */
interface NormalizeSheetContext {
  readonly input?: { readonly prompt?: string; readonly sheetType?: string } & DeliverableFactsInput;
  readonly generator?: string;
}

/**
 * Repair any object into a valid {@link SheetSpec}; never throws. A sheet without columns is dropped, and so is one
 * without rows, unless the object itself names what is `missing`: then the empty columns stay. Only its author knows
 * whether data was missing or got lost, so nothing here claims it, and an example is never empty.
 */
export function normalizeSheetSpec(input: unknown, context: NormalizeSheetContext = {}): SheetSpec {
  const obj = isRecord(input) ? input : {};
  const rawSheets = Array.isArray(obj.sheets) ? obj.sheets : [];
  const cut: string[] = [];
  const named = normalizeFacts(obj, context.input);
  const keepEmpty = named.missing !== undefined && named.example !== true;
  const sheets: SheetTab[] = [];
  let cellsLeft = MAX_CELLS;
  for (const [index, raw] of capped(rawSheets, MAX_SHEETS, "sheets", cut).entries()) {
    const sheet = normalizeSheet(raw, index, { cellsLeft, keepEmpty, cut });
    if (sheet === undefined) continue;
    sheets.push(sheet);
    cellsLeft -= sheet.rows.length * sheet.columns.length;
  }
  if (rawSheets.length > MAX_SHEETS) {
    const names = rawSheets.slice(MAX_SHEETS).map((sheet, index) => sheetName(isRecord(sheet) ? sheet : {}, MAX_SHEETS + index));
    cut[0] += `: ${names.join(", ")}`;
  }
  const facts = normalizeFacts(obj, context.input, cut);

  const title = cleanString(obj.title) ?? (textStart(cleanString(context.input?.prompt) ?? "", 80) || "Untitled sheet");
  const subtitle = cleanString(obj.subtitle);
  const metadata = normalizeMetadata(obj.metadata, context);

  return {
    version: SHEET_SPEC_VERSION,
    title: factsTitle(title, facts),
    ...(subtitle !== undefined ? { subtitle } : {}),
    sheets,
    ...(metadata !== undefined ? { metadata } : {}),
    ...facts
  };
}

/** Normalize one tab; returns undefined when it has no columns, or came without rows and is not kept empty. */
function normalizeSheet(
  input: unknown,
  index: number,
  { cellsLeft, keepEmpty, cut }: { readonly cellsLeft: number; readonly keepEmpty: boolean; readonly cut: string[] }
): SheetTab | undefined {
  const obj = isRecord(input) ? input : {};
  const name = sheetName(obj, index);
  const rawColumns = Array.isArray(obj.columns) ? obj.columns : [];
  const columns = capped(rawColumns, MAX_COLUMNS, `columns of the sheet "${name}"`, cut).map(normalizeColumn);
  if (columns.length === 0) return undefined;
  const rawRows = Array.isArray(obj.rows) ? obj.rows : [];
  if (rawRows.length === 0 && !keepEmpty) {
    cut.push(`the sheet "${name}" (it came without rows)`);
    return undefined;
  }
  const kept = Math.min(rawRows.length, MAX_ROWS, Math.floor(cellsLeft / columns.length));
  if (rawRows.length > kept) {
    cut.push(
      `the last ${rawRows.length - kept} of ${rawRows.length} rows of the sheet "${name}", which no sum counts (the limit is ${MAX_ROWS} rows in a sheet and ${MAX_CELLS} cells in all)`
    );
  }
  const rows = rawRows.slice(0, kept).map((row) => normalizeRow(row, columns.length));
  const beyond = rawRows.slice(0, kept).flatMap((row) => rowCells(row).slice(rawColumns.length)).filter((cell) => cell !== null && cell !== undefined && cell !== "").length;
  if (beyond > 0) {
    cut.push(`${beyond} cell${beyond === 1 ? "" : "s"} beyond the last column of the sheet "${name}"`);
  }
  const note = cleanString(obj.note);
  const formulas = normalizeFormulas(obj.formulas);
  // Validate + repair every formula against THIS grid so no error token (`#VALUE!`/`#DIV/0!`/…) can reach the
  // renderer: absolute/European refs are rescued to live formulas, broken ones become empty cells.
  const tab = repairSheetFormulas({
    name,
    columns,
    rows,
    ...(formulas !== undefined ? { formulas } : {}),
    ...(note !== undefined ? { note } : {})
  });
  const emptied = rows.flatMap((row, r) => row.filter((cell, c) => typeof cell === "string" && cell.trimStart().startsWith("=") && tab.rows[r]![c] === null));
  const dropped = emptied.length + Object.keys(formulas ?? {}).length - Object.keys(tab.formulas ?? {}).length;
  if (dropped > 0) {
    cut.push(`${dropped} formula${dropped === 1 ? "" : "s"} of the sheet "${name}" that cannot be calculated`);
  }
  return tab;
}

function sheetName(obj: Record<string, unknown>, index: number): string {
  return cleanString(obj.name) ?? `Sheet ${index + 1}`;
}

function normalizeColumn(input: unknown): SheetColumn {
  if (typeof input === "string") return { header: input, type: "text" };
  const obj = isRecord(input) ? input : {};
  const header = cleanString(obj.header) ?? cleanString(obj.name) ?? cleanString(obj.label) ?? "";
  const typeRaw = typeof obj.type === "string" ? obj.type.toLowerCase() : "text";
  const type: SheetColumnType = COLUMN_TYPES.has(typeRaw as SheetColumnType) ? (typeRaw as SheetColumnType) : "text";
  const decimals = typeof obj.decimals === "number" && Number.isFinite(obj.decimals)
    ? Math.max(0, Math.min(6, Math.floor(obj.decimals)))
    : undefined;
  const unit = cleanString(obj.unit);
  return {
    header,
    type,
    ...(decimals !== undefined ? { decimals } : {}),
    ...(unit !== undefined ? { unit } : {})
  };
}

/** Coerce a row to exactly `width` cells (pad with null / truncate); each cell to a {@link CellValue}. */
function normalizeRow(input: unknown, width: number): CellValue[] {
  const source = rowCells(input);
  const cells: CellValue[] = [];
  for (let c = 0; c < width; c += 1) {
    cells.push(normalizeCell(source[c]));
  }
  return cells;
}

/** The cells of a row, given as a list, as an object or as a single value. */
function rowCells(row: unknown): unknown[] {
  return Array.isArray(row) ? row : isRecord(row) ? Object.values(row) : [row];
}

function normalizeCell(value: unknown): CellValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value;
  return String(value);
}

/** Keep only A1-addressed string formulas. */
function normalizeFormulas(input: unknown): Record<string, string> | undefined {
  if (!isRecord(input)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (/^[A-Za-z]+\d+$/.test(key.trim()) && typeof value === "string" && value.trim().length > 0) {
      out[key.trim().toUpperCase()] = value.trim();
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeMetadata(input: unknown, context: NormalizeSheetContext): SheetSpecMetadata | undefined {
  const obj = isRecord(input) ? input : {};
  const prompt = cleanString(obj.prompt) ?? cleanString(context.input?.prompt);
  const sheetType = cleanString(obj.sheetType) ?? cleanString(context.input?.sheetType);
  const generator = cleanString(obj.generator) ?? cleanString(context.generator);
  const meta: SheetSpecMetadata = {
    ...(prompt !== undefined ? { prompt } : {}),
    ...(sheetType !== undefined ? { sheetType } : {}),
    ...(generator !== undefined ? { generator } : {})
  };
  return Object.keys(meta).length > 0 ? meta : undefined;
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
import { textStart } from "../../../society-text-cut.js";
