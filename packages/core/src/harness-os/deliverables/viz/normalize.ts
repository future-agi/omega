/**
 * @module harness-os/deliverables/viz/normalize
 *
 * Repair any loose object (a model's JSON, an edited spec) into a valid, deterministic {@link VizSpec}. The
 * generator optimizes for depth over schema compliance, so this is the safety net: it coerces numeric strings,
 * assigns stable ids, caps series to the palette's 8 slots (folding the rest into "Other" for a pie), clamps the
 * chart count, and names a chart that it drops. Deterministic + timestamp-free so identical input => identical spec bytes.
 */

import { capped, factsTitle, normalizeFacts } from "../facts.js";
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
const MAX_KPIS = 4;

const CHART_TYPES: ReadonlySet<string> = new Set(["bar", "line", "area", "pie", "scatter"]);
const VALUE_FORMATS: ReadonlySet<string> = new Set(["number", "compact", "currency", "percent"]);
const DIRECTIONS: ReadonlySet<string> = new Set(["up", "down", "flat"]);

/** Context threaded through normalization: the originating input + the generator identity. */
export interface NormalizeContext {
  readonly input?: VizGenerationInput;
  readonly generator?: string;
}

/**
 * Normalize an arbitrary object into a valid {@link VizSpec}. A chart without numbers is dropped and named in `leftOut`.
 * Throws {@link VizError} `invalid_spec` when no chart is left, unless the object itself names what is `missing`: a
 * dashboard without charts then shows that. An example is never empty.
 */
export function normalizeVizSpec(raw: unknown, ctx: NormalizeContext = {}): VizSpec {
  const obj = isRecord(raw) ? raw : {};
  const cut: string[] = [];
  const rawCharts = asArray(obj.charts);
  const normalized = rawCharts.map((c, i) => normalizeChart(c, i, cut));
  const charts = capped(normalized.filter((c): c is VizChart => c !== undefined), MAX_CHARTS, "charts", cut);
  rawCharts.forEach((c, i) => {
    const chartTitle = normalized[i] === undefined && isRecord(c) ? cleanString(c.title) : undefined;
    if (chartTitle !== undefined) cut.push(`the chart "${chartTitle}" (it came without a number that can be read)`);
  });
  const kpis = capped(asArray(obj.kpis).map(normalizeKpi).filter((k): k is VizKpi => k !== undefined), MAX_KPIS, "key figures", cut);
  const facts = normalizeFacts(obj, ctx.input, cut);
  if (charts.length === 0 && (facts.missing === undefined || facts.example === true)) {
    throw new VizError("invalid_spec", "The dashboard has no renderable chart (every chart lacked numeric data).");
  }
  const title = cleanString(obj.title) ?? deriveTitle(ctx.input?.prompt) ?? "Dashboard";
  const columns = obj.layout !== undefined && isRecord(obj.layout) && obj.layout.columns === 1 ? 1 : charts.length > 1 ? 2 : 1;

  const subtitle = cleanString(obj.subtitle);
  const source = cleanString(obj.source);
  const metadata: VizSpec["metadata"] = {
    ...(ctx.input?.prompt !== undefined ? { prompt: ctx.input.prompt.trim() } : {}),
    ...(ctx.generator !== undefined ? { generator: ctx.generator } : {}),
    ...(source !== undefined ? { source } : {})
  };

  return {
    version: VIZ_SPEC_VERSION,
    title: factsTitle(title, facts),
    ...(subtitle !== undefined ? { subtitle } : {}),
    ...(kpis.length > 0 ? { kpis } : {}),
    charts,
    layout: { columns },
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    ...facts
  };
}

/** Normalize one chart; returns undefined if it carries no numeric data (dropped by the caller). */
function normalizeChart(raw: unknown, index: number, cut: string[]): VizChart | undefined {
  if (!isRecord(raw)) return undefined;
  const type: VizChartType = CHART_TYPES.has(String(raw.type)) ? (raw.type as VizChartType) : "bar";
  const title = cleanString(raw.title) ?? `Chart ${index + 1}`;
  const own: string[] = [];
  let series = asArray(raw.series)
    .map((entry) => normalizeSeries(entry, title, own))
    .filter((s): s is VizSeries => s !== undefined);
  if (series.length === 0) return undefined; // the caller names the chart, so its own entries are not needed
  cut.push(...own);
  series = type === "pie" ? capped(series, 1, `series of the pie "${title}"`, cut).map((s) => foldPieSlices(s, title, cut)) : capped(series, VIZ_MAX_SERIES, `series of "${title}"`, cut);
  if (series.every((s) => s.points.length === 0)) return undefined;

  const axes = normalizeAxes(raw.axes);
  const subtitle = cleanString(raw.subtitle);
  return {
    id: `c${index + 1}`,
    type,
    title,
    ...(subtitle !== undefined ? { subtitle } : {}),
    series,
    ...(axes !== undefined ? { axes } : {}),
    ...(raw.stacked === true ? { stacked: true } : {}),
    ...(raw.span === 2 ? { span: 2 as const } : {})
  };
}

/** Normalize one series: a clean name + up to {@link MAX_POINTS} coerced points. */
function normalizeSeries(raw: unknown, title: string, cut: string[]): VizSeries | undefined {
  if (!isRecord(raw)) return undefined;
  const rawPoints = asArray(raw.points);
  const given = rawPoints.map(normalizePoint).filter((p): p is VizPoint => p !== undefined);
  if (given.length < rawPoints.length) {
    cut.push(`${rawPoints.length - given.length} of ${rawPoints.length} points of "${title}" without a number that can be read`);
  }
  const points = capped(given, MAX_POINTS, `points of "${title}"`, cut);
  if (points.length === 0) return undefined;
  return { name: cleanString(raw.name) ?? "Series", points };
}

/** Coerce a loose point into `{ x, y }` — x stays a label or number, y is parsed from strings like "$1.2M". */
function normalizePoint(raw: unknown): VizPoint | undefined {
  if (!isRecord(raw)) return undefined;
  const y = toNumber(raw.y);
  if (y === undefined) return undefined;
  const x = typeof raw.x === "number" && Number.isFinite(raw.x) ? raw.x : cleanString(raw.x) ?? "";
  return { x, y };
}

/** Fold a pie's slices beyond the 8-slot cap into a single "Other" slice (never cycle a 9th hue). */
function foldPieSlices(series: VizSeries, title: string, cut: string[]): VizSeries {
  if (series.points.length <= VIZ_MAX_SERIES) return series;
  cut.push(`${series.points.length - VIZ_MAX_SERIES + 1} slices of "${title}", added up as Other`);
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
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  const suffix = /([kmb])\s*$/i.exec(trimmed);
  const scale = suffix === null ? 1 : suffix[1]!.toLowerCase() === "k" ? 1e3 : suffix[1]!.toLowerCase() === "m" ? 1e6 : 1e9;
  const digits = trimmed.replace(/[^0-9.,+-]/g, "");
  // A comma is the decimal mark in "1.200,50" and "12,5", and stands between thousands in "3,400".
  const decimalComma = /^[+-]?(?:\d{1,3}(?:\.\d{3})+|\d+),\d+$/.test(digits) && !/^[+-]?\d{1,3},\d{3}$/.test(digits);
  const cleaned = decimalComma ? digits.replaceAll(".", "").replace(",", ".") : digits.replaceAll(",", "");
  if (cleaned === "" || cleaned === "-" || cleaned === "+") return undefined;
  const n = Number(cleaned) * scale;
  return Number.isFinite(n) ? n : undefined;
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
