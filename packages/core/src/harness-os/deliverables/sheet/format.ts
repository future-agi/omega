/**
 * @module harness-os/deliverables/sheet/format
 *
 * Pure, deterministic display formatting for an {@link EvaluatedCell} given its {@link SheetColumn} — the one
 * place currency/percent/number/date presentation lives, shared by the HTML renderer, the XLSX number formats and the
 * CSV exporter so they never drift. No `Intl`/locale (would vary by host); a small fixed formatter keeps output
 * reproducible.
 */

import type { EvaluatedCell } from "./formula.js";
import type { SheetColumn } from "./types.js";

/** How a column shows a number: what stands before and after it, and its decimals. */
interface NumberStyle {
  readonly prefix: string;
  readonly suffix: string;
  readonly decimals: number;
}

/** A unit stands in every cell of its column, so a very long one would make a page that no browser opens. */
const MAX_UNIT = 40;

/** The number style of a column; undefined for a text or date column, where a number is shown as it is. */
function numberStyle(column: SheetColumn | undefined): NumberStyle | undefined {
  if (column === undefined || column.type === "text" || column.type === "date") return undefined;
  const fallback = column.type === "currency" ? 0 : column.type === "percent" ? 1 : 2;
  const decimals = Math.min(Math.max(Math.trunc(column.decimals ?? fallback), 0), 15);
  if (column.type === "percent") return { prefix: "", suffix: "%", decimals };
  // Here "8%" is 0.08 and 8 is 8, so a "%" behind the number would be wrong for one of them. A unit without a letter or a
  // currency sign would look like a part of the number: "-" before 10 is minus ten.
  const given = column.unit ?? "";
  const unit = given.includes("%") || !/[\p{L}\p{Sc}]/u.test(given) ? "" : given.slice(0, MAX_UNIT);
  // Money stands in front ("€5", "EUR 5"), another unit behind ("5 kg").
  const isMoney = column.type === "currency" || /\p{Sc}/u.test(unit);
  if (!isMoney) return { prefix: "", suffix: unit === "" ? "" : ` ${unit}`, decimals };
  return { prefix: /[\p{L}\p{N}.]$/u.test(unit) ? `${unit} ` : unit, suffix: "", decimals };
}

/** Group a whole-number string with thousands separators: "1234567" → "1,234,567". */
function group(intPart: string): string {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Format a finite number to fixed decimals with thousands grouping (without its minus). */
function fixed(value: number, decimals: number): string {
  const [intPart, frac] = roundHalfUp(Math.abs(value), decimals).toFixed(decimals).split(".");
  return frac !== undefined ? `${group(intPart!)}.${frac}` : group(intPart!);
}

/** Round as a spreadsheet does: a half goes away from zero, and 1.005 is a half although binary keeps a bit less. */
export function roundHalfUp(value: number, places: number): number {
  const factor = 10 ** places;
  const scaled = cleanFloat(Math.abs(value) * factor);
  const rounded = Math.round(scaled) / factor;
  return Number.isFinite(rounded) ? Math.sign(value) * rounded : value;
}

/**
 * The display string for a computed cell. Errors show their token verbatim, a formula without a value shows itself;
 * numeric values format per the column type (currency prefixes its unit, percent multiplies by 100 + appends "%");
 * text passes through.
 */
export function formatCellDisplay(cell: EvaluatedCell, column: SheetColumn | undefined): string {
  const style = numberStyle(column);
  if (typeof cell.value !== "number" || style === undefined) return cellExportValue(cell);
  const shown = column?.type === "percent" ? cell.value * 100 : cell.value;
  return `${cell.value < 0 ? "-" : ""}${style.prefix}${fixed(shown, style.decimals)}${style.suffix}`;
}

/** The Excel number format that shows a column's numbers as {@link formatCellDisplay} does. */
export function excelNumberFormat(column: SheetColumn | undefined): string | undefined {
  const style = numberStyle(column);
  if (style === undefined) return undefined;
  const decimals = style.decimals > 0 ? `.${"0".repeat(style.decimals)}` : "";
  return `${quoted(style.prefix)}#,##0${decimals}${column?.type === "percent" ? "%" : quoted(style.suffix)}`;
}

/** Fixed text inside a number format; a format holds 255 characters at most. */
function quoted(text: string): string {
  return text === "" ? "" : `"${text.replace(/"/g, '"\\""')}"`;
}

/**
 * The plain machine value for exports: the computed number for numeric cells, else the raw string/blank. A number has 12
 * figures as ever (1/3 is 0.333333333333), and 15 from ten billion on, where 12 would cost it its cents.
 */
export function cellExportValue(cell: EvaluatedCell): string {
  if (cell.error !== undefined) return cell.error;
  if (cell.uncomputed === true) return `=${cell.formula}`;
  if (cell.value === null) return "";
  if (typeof cell.value === "number") return String(Math.abs(cell.value) < 1e10 ? Number(cell.value.toPrecision(12)) : cleanFloat(cell.value));
  if (typeof cell.value === "boolean") return cell.value ? "TRUE" : "FALSE";
  return cell.value;
}

/** Strip binary-float epsilon (0.1+0.2, 57591.00000000001) by rounding a fraction to the 15 figures a spreadsheet keeps. */
export function cleanFloat(value: number): number {
  return Number.isFinite(value) && !Number.isInteger(value) ? Number(value.toPrecision(15)) : value;
}
