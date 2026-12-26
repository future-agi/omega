/**
 * @module harness-os/deliverables/viz/normalize
 *
 * Repair any loose object (a model's JSON, an edited spec) into a valid, deterministic {@link VizSpec}. The
 * generator optimizes for depth over schema compliance, so this is the safety net: it coerces numeric strings,
 * assigns stable ids, caps series to the palette's 8 slots (folding the rest into "Other" for a pie), clamps the
 * chart count, and drops empty charts. Deterministic + timestamp-free so identical input => identical spec bytes.
 */

import { VizError } from "./errors.js";
import { VIZ_MAX_SERIES } from "./palette.js";
import {
  VIZ_SPEC_VERSION,
  type VizAxis,
  type VizChart,
  type VizChartType,
  type VizDeltaDirection,
  type VizGenerationInput,
  type VizKpi,
  type VizPoint,
  type VizSeries,
  type VizSpec,
  type VizValueFormat
} from "./types.js";

/** Hard bounds. */
export const MAX_CHARTS = 6;
export const MAX_POINTS = 500;

const CHART_TYPES: ReadonlySet<string> = new Set(["bar", "line", "area", "pie", "scatter"]);
const VALUE_FORMATS: ReadonlySet<string> = new Set(["number", "compact", "currency", "percent"]);
const DIRECTIONS: ReadonlySet<string> = new Set(["up", "down", "flat"]);

/** Context threaded through normalization: the originating input + the generator identity. */
export interface NormalizeContext {
  readonly input?: VizGenerationInput;
  readonly generator?: string;
}

/** Normalize an arbitrary object into a valid {@link VizSpec}. Throws {@link VizError} `invalid_spec` if no chart survives. */
export function normalizeVizSpec(raw: unknown, ctx: NormalizeContext = {}): VizSpec {
  const obj = isRecord(raw) ? raw : {};
  const charts = asArray(obj.charts)
    .map((c, i) => normalizeChart(c, i))
    .filter((c): c is VizChart => c !== undefined)
    .slice(0, MAX_CHARTS);
  if (charts.length === 0) {
    throw new VizError("invalid_spec", "The dashboard has no renderable chart (every chart lacked numeric data).");
  }
  const title = cleanString(obj.title) ?? deriveTitle(ctx.input?.prompt) ?? "Dashboard";
  const columns = obj.layout !== undefined && isRecord(obj.layout) && obj.layout.columns === 1 ? 1 : charts.length > 1 ? 2 : 1;
  const kpis = asArray(obj.kpis)
    .map(normalizeKpi)
    .filter((k): k is VizKpi => k !== undefined)
    .slice(0, 4);

  const subtitle = cleanString(obj.subtitle);
  const source = cleanString(obj.source);
  const metadata: VizSpec["metadata"] = {
    ...(ctx.input?.prompt !== undefined ? { prompt: ctx.input.prompt.trim() } : {}),
    ...(ctx.generator !== undefined ? { generator: ctx.generator } : {}),
    ...(source !== undefined ? { source } : {})
  };

  return {
    version: VIZ_SPEC_VERSION,
    title,
    ...(subtitle !== undefined ? { subtitle } : {}),
    ...(kpis.length > 0 ? { kpis } : {}),
    charts,
    layout: { columns },
    ...(Object.keys(metadata).length > 0 ? { metadata } : {})
  };
}

/** Normalize one chart; returns undefined if it carries no numeric data (dropped by the caller). */
function normalizeChart(raw: unknown, index: number): VizChart | undefined {
  if (!isRecord(raw)) return undefined;
  const type: VizChartType = CHART_TYPES.has(String(raw.type)) ? (raw.type as VizChartType) : "bar";
  const decimalComma = hasDecimalComma(asArray(raw.series));
  let series = asArray(raw.series)
    .map((s) => normalizeSeries(s, decimalComma))
    .filter((s): s is VizSeries => s !== undefined);
  if (series.length === 0) return undefined;
  series = type === "pie" ? [foldPieSlices(series[0]!)] : series.slice(0, VIZ_MAX_SERIES);
  if (series.every((s) => s.points.length === 0)) return undefined;

  const axes = normalizeAxes(raw.axes);
  const subtitle = cleanString(raw.subtitle);
  return {
    id: `c${index + 1}`,
    type,
    title: cleanString(raw.title) ?? `Chart ${index + 1}`,
    ...(subtitle !== undefined ? { subtitle } : {}),
    series,
    ...(axes !== undefined ? { axes } : {}),
    ...(raw.stacked === true ? { stacked: true } : {}),
    ...(raw.span === 2 ? { span: 2 as const } : {})
  };
}

/** Normalize one series: a clean name + up to {@link MAX_POINTS} coerced points. */
function normalizeSeries(raw: unknown, decimalComma: boolean): VizSeries | undefined {
  if (!isRecord(raw)) return undefined;
  const points = asArray(raw.points)
    .map((p) => normalizePoint(p, decimalComma))
    .filter((p): p is VizPoint => p !== undefined)
    .slice(0, MAX_POINTS);
  if (points.length === 0) return undefined;
  return { name: cleanString(raw.name) ?? "Series", points };
}

/** Coerce a loose point into `{ x, y }` — x stays a label or number, y is parsed from strings like "$1.2M". */
function normalizePoint(raw: unknown, decimalComma: boolean): VizPoint | undefined {
  if (!isRecord(raw)) return undefined;
  const y = decimalComma ? readNumber(raw.y, true) : toNumber(raw.y);
  if (y === undefined) return undefined;
  const x = typeof raw.x === "number" && Number.isFinite(raw.x) ? raw.x : cleanString(raw.x) ?? "";
  return { x, y };
}

/** Fold a pie's slices beyond the 8-slot cap into a single "Other" slice (never cycle a 9th hue). */
function foldPieSlices(series: VizSeries): VizSeries {
  if (series.points.length <= VIZ_MAX_SERIES) return series;
  const kept = series.points.slice(0, VIZ_MAX_SERIES - 1);
  const rest = series.points.slice(VIZ_MAX_SERIES - 1).reduce((a, p) => a + p.y, 0);
  return { name: series.name, points: [...kept, { x: "Other", y: rest }] };
}

/** Normalize an axes object; returns undefined when neither axis carries anything useful. */
function normalizeAxes(raw: unknown): { x?: VizAxis; y?: VizAxis } | undefined {
  if (!isRecord(raw)) return undefined;
  const x = normalizeAxis(raw.x);
  const y = normalizeAxis(raw.y);
  if (x === undefined && y === undefined) return undefined;
  return { ...(x !== undefined ? { x } : {}), ...(y !== undefined ? { y } : {}) };
}

function normalizeAxis(raw: unknown): VizAxis | undefined {
  if (!isRecord(raw)) return undefined;
  const label = cleanString(raw.label);
  const format = VALUE_FORMATS.has(String(raw.format)) ? (raw.format as VizValueFormat) : undefined;
  const unit = cleanString(raw.unit);
  if (label === undefined && format === undefined && unit === undefined) return undefined;
  return { ...(label !== undefined ? { label } : {}), ...(format !== undefined ? { format } : {}), ...(unit !== undefined ? { unit } : {}) };
}

/** Normalize one KPI tile. */
function normalizeKpi(raw: unknown): VizKpi | undefined {
  if (!isRecord(raw)) return undefined;
  const label = cleanString(raw.label);
  const value = cleanString(raw.value);
  if (label === undefined || value === undefined) return undefined;
  const delta = isRecord(raw.delta) ? raw.delta : undefined;
  const deltaLabel = delta !== undefined ? cleanString(delta.label) : undefined;
  if (delta === undefined || deltaLabel === undefined) {
    return { label, value };
  }
  const direction: VizDeltaDirection = DIRECTIONS.has(String(delta.direction)) ? (delta.direction as VizDeltaDirection) : "flat";
  return {
    label,
    value,
    delta: { label: deltaLabel, direction, ...(typeof delta.good === "boolean" ? { good: delta.good } : {}) }
  };
}

/** Parse a number from a JSON number OR a human string ("$1.2M", "3,400", "12%", "1.5k", "1.200,50 €"). */
export function toNumber(value: unknown): number | undefined {
  return readNumber(value, typeof value === "string" && saysDecimalComma(digitsOf(value)));
}

function readNumber(value: unknown, decimalComma: boolean): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  const suffix = /([kmb])\s*$/i.exec(value.trim());
  const scale = suffix === null ? 1 : suffix[1]!.toLowerCase() === "k" ? 1e3 : suffix[1]!.toLowerCase() === "m" ? 1e6 : 1e9;
  const digits = digitsOf(value);
  const cleaned = decimalComma ? digits.replaceAll(".", "").replace(",", ".") : digits.replaceAll(",", "");
  if (cleaned === "" || cleaned === "-" || cleaned === "+") return undefined;
  const n = Number(cleaned) * scale;
  return Number.isFinite(n) ? n : undefined;
}

const digitsOf = (value: string): string => value.replace(/[^0-9.,+-]/g, "");

/** Whether the comma can only be the decimal mark: "1.200,50", "12,5", "0,125". In "3,400" it can stand between thousands. */
const saysDecimalComma = (digits: string): boolean =>
  /^[+-]?(?:\d{1,3}(?:\.\d{3})+|\d+),\d+$/.test(digits) && !/^[+-]?[1-9]\d{0,2},\d{3}$/.test(digits);

/** Whether the point can only be the decimal mark: "1,200.50", "12.5", "0.125", and "1,234,567" beside them. In "3.400" it can stand between thousands. */
const saysDecimalPoint = (digits: string): boolean =>
  /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d*|,\d{3})$/.test(digits) || (/^[+-]?\d*\.\d+$/.test(digits) && !/^[+-]?[1-9]\d{0,2}\.\d{3}$/.test(digits));

/** One chart is written one way: where one amount can only have a decimal comma, "3.400" beside it is 3400 and "12,500" is 12.5. */
function hasDecimalComma(series: readonly unknown[]): boolean {
  const amounts = series.flatMap((s) => (isRecord(s) ? asArray(s.points) : [])).flatMap((p) => (isRecord(p) && typeof p.y === "string" ? [digitsOf(p.y)] : []));
  return amounts.some(saysDecimalComma) && !amounts.some(saysDecimalPoint);
}

/** Derive a short title from a prompt when the model gives none. */
function deriveTitle(prompt: string | undefined): string | undefined {
  if (prompt === undefined) return undefined;
  const cleaned = prompt.replace(/^(build|create|make|visuali[sz]e|show|a dashboard (for|of)?|chart)\b[:\s-]*/i, "").trim();
  const short = cleaned.split(/[.\n]/)[0]!.trim();
  if (short.length === 0) return undefined;
  return short.length > 70 ? `${short.slice(0, 67)}…` : short.charAt(0).toUpperCase() + short.slice(1);
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
