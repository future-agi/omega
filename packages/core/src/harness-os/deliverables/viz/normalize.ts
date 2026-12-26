/**
 * @module harness-os/deliverables/viz/normalize
 *
 * Repair any loose object (a model's JSON, an edited spec) into a valid, deterministic {@link VizSpec}. The
 * generator optimizes for depth over schema compliance, so this is the safety net: it coerces numeric strings,
 * assigns stable ids, caps series to the palette's 8 slots (folding the rest into "Other" for a pie), clamps the
 * chart count, and names a chart that it drops. Deterministic + timestamp-free so identical input => identical spec bytes.
 */

import { capped, factsTitle, normalizeFacts } from "../facts.js";
import { belowZeroNotDrawn } from "./below-zero.js";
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
  const amounts = asArray(raw.series).flatMap((entry) => (isRecord(entry) ? asArray(entry.points) : [])).map((point) => (isRecord(point) ? point.y : undefined));
  const mark = decimalMark(amounts);
  const unclear = amounts.filter((amount) => readAmount(amount, mark)?.other !== undefined);
  if (unclear.length > 0) {
    const { value, other } = readAmount(unclear[0], mark)!;
    const text = String(unclear[0]);
    own.push(`the second meaning of ${unclear.length} of ${amounts.length} amounts of "${title}": ${JSON.stringify(shortened(text, 40))} is drawn as ${value} and can also mean ${other} (a plain number settles it)`);
  }
  let series = asArray(raw.series)
    .map((entry) => normalizeSeries(entry, title, own, mark))
    .filter((s): s is VizSeries => s !== undefined);
  if (series.length === 0) return undefined; // the caller names the chart, so its own entries are not needed
  cut.push(...own);
  series = type === "pie" ? capped(series, 1, `series of the pie "${title}"`, cut).map((s) => foldPieSlices(s, title, cut)) : capped(series, VIZ_MAX_SERIES, `series of "${title}"`, cut);
  if (series.every((s) => s.points.length === 0)) return undefined;

  const axes = normalizeAxes(raw.axes);
  const subtitle = cleanString(raw.subtitle);
  const chart: VizChart = {
    id: `c${index + 1}`,
    type,
    title,
    ...(subtitle !== undefined ? { subtitle } : {}),
    series,
    ...(axes !== undefined ? { axes } : {}),
    ...(raw.stacked === true ? { stacked: true } : {}),
    ...(raw.span === 2 ? { span: 2 as const } : {})
  };
  const notDrawn = belowZeroNotDrawn(chart);
  if (notDrawn !== undefined) cut.push(notDrawn);
  return chart;
}

/** Normalize one series: a clean name + up to {@link MAX_POINTS} coerced points. */
function normalizeSeries(raw: unknown, title: string, cut: string[], mark: DecimalMark | undefined): VizSeries | undefined {
  if (!isRecord(raw)) return undefined;
  const rawPoints = asArray(raw.points);
  const given = rawPoints.map((point) => normalizePoint(point, mark)).filter((p): p is VizPoint => p !== undefined);
  if (given.length < rawPoints.length) {
    cut.push(`${rawPoints.length - given.length} of ${rawPoints.length} points of "${title}" without a number that can be read`);
  }
  const points = capped(given, MAX_POINTS, `points of "${title}"`, cut);
  if (points.length === 0) return undefined;
  return { name: cleanString(raw.name) ?? "Series", points };
}

/** Coerce a loose point into `{ x, y }` — x stays a label or number, y is parsed from strings like "$1.2M". */
function normalizePoint(raw: unknown, mark: DecimalMark | undefined): VizPoint | undefined {
  if (!isRecord(raw)) return undefined;
  const y = readAmount(raw.y, mark)?.value;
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

/** `text` in at most `max` units, cut between two characters as a reader sees them, so that no emoji or accent is split. */
function shortened(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text.slice(0, max + 1)).containing(max - 1);
  return `${text.slice(0, cut?.index)}…`;
}

type DecimalMark = "." | ",";

/** An amount as it is drawn, and what its text can mean as well when nothing settles it. */
interface Amount {
  readonly value: number;
  readonly other?: number;
}

const MONEY = String.raw`(?:(?:US|CA|AU|HK|NZ|[ACRS])?\p{Sc}|AUD|CAD|CHF|CNY|EUR|GBP|INR|JPY|USD|Rs\.?)`;
/** An amount that stands in brackets as a whole is a minus in accounting: "(640)", "$(4,750)". */
const IN_BRACKETS = new RegExp(String.raw`^${MONEY}?\((${MONEY}?\.?\d[\d.,'’]*[kmb]?%?${MONEY}?)\)(?:${MONEY}|%)?$`, "iu");
/** The point of a word in front of an amount ("Rs. 4,750"). In "USD.50" it can be the decimal mark. */
const POINT_OF_A_WORD = /(?<=\p{L})\.(?=.)|(?<=\bRs|\.\p{L})\./giu;
/** Behind such a point an amount with a mark of its own begins: ".4,750" is none, so the point of "Fr.4,750" is the word's. */
const HOLDS_A_MARK = /^\d+[.,'’]\d/;
/** "1.200,50", "12,5" and "1.234.567"; "3,400" holds thousands. */
const DECIMAL_COMMA = /^[+-]?(?:(?:\d{1,3}(?:\.\d{3})+|\d+),\d+|\d{1,3}(?:\.\d{3}){2,})$/;
const THOUSANDS_COMMA = /^[+-]?[1-9]\d{0,2},\d{3}$/;
/** "1.200" is 1.2 where the point is the decimal mark, and 1200 where it stands between thousands. */
const POINT_AND_THREE = /^[+-]?[1-9]\d{0,2}\.\d{3}$/;

/** Parse a number from a JSON number OR a human string ("$1.2M", "3,400", "12%", "1.5k", "1.200,50 €", "(640)"). */
export function toNumber(value: unknown): number | undefined {
  return readAmount(value)?.value;
}

/** Read one amount. `mark` is the decimal mark of the amounts around it, when they show one. */
function readAmount(value: unknown, mark?: DecimalMark): Amount | undefined {
  // Adding 0 makes a zero below zero a plain one: a saved file has no "-0", so it would open with another text than now.
  if (typeof value === "number") return Number.isFinite(value) ? { value: value + 0 } : undefined;
  if (typeof value !== "string") return undefined;
  const { digits, scale, sign } = takeApart(value);
  const plain = digits.replaceAll(".", "").replace(",", ".");
  const open = scale === 1 && POINT_AND_THREE.test(digits) && !value.includes("%");
  const read = isDecimalComma(digits) || (open && mark === ",") ? plain : digits.replaceAll(",", "");
  if (read === "" || read === "-" || read === "+") return undefined;
  const n = Number(read) * scale + 0;
  if (!Number.isFinite(n)) return undefined;
  // Two readings, and nothing settles it: the point stays the decimal mark, "3,850" thousands, and brackets or a dash no minus.
  const grouped = scale === 1 && mark === "," && THOUSANDS_COMMA.test(digits);
  const other = open && mark === undefined ? Number(plain) : grouped ? Number(digits.replace(",", ".")) : sign === "unclear" && n > 0 ? -n : undefined;
  return { value: n, ...(other !== undefined ? { other } : {}) };
}

/** The digits, marks and signs of a written amount, what its k, M or B stands for, and whether its sign is unclear. */
function takeApart(value: string): { digits: string; scale: number; sign?: "unclear" } {
  const inside = IN_BRACKETS.exec(value.replace(/\s+/g, ""))?.[1];
  const text = inside === undefined ? value.trim() : `-${inside}`;
  const suffix = /([kmb])\s*$/i.exec(text)?.[1]!.toLowerCase();
  const front = /^\D*/.exec(text)![0];
  const rest = text.slice(front.length);
  const words = HOLDS_A_MARK.test(rest) ? front.replace(/(?<=\p{L})\.$/u, "") : front;
  // The minus in front of the first word, or the first one behind the last word; the time grows with the length only.
  const signed = words.replace(POINT_OF_A_WORD, "").replace(/^\P{L}*\u2212|\u2212(?<=\p{L}[^\p{L}\u2212]*\u2212)\P{L}*$/u, (part) => part.replace("\u2212", "-"));
  return {
    digits: (signed + rest).replace(/[^0-9.,+-]/g, ""),
    scale: suffix === undefined ? 1 : suffix === "k" ? 1e3 : suffix === "m" ? 1e6 : 1e9,
    ...(/[(–—]/.test(front) ? { sign: "unclear" } : {})
  };
}

function isDecimalComma(digits: string): boolean {
  return DECIMAL_COMMA.test(digits) && !THOUSANDS_COMMA.test(digits);
}

/** The decimal mark that the amounts of a chart show beyond doubt; undefined when they show none or both. */
function decimalMark(amounts: readonly unknown[]): DecimalMark | undefined {
  const marks = new Set<DecimalMark>();
  for (const amount of amounts) {
    const digits = typeof amount === "string" ? takeApart(amount).digits : "";
    if (isDecimalComma(digits)) marks.add(",");
    else if (/^[+-]?\d{1,3}(?:,\d{3}){2,}$|^[+-]?[\d,]*\.\d+$/.test(digits) && !POINT_AND_THREE.test(digits)) marks.add(".");
  }
  return marks.size === 1 ? [...marks][0] : undefined;
}

/** Derive a short title from a prompt when the model gives none. */
function deriveTitle(prompt: string | undefined): string | undefined {
  if (prompt === undefined) return undefined;
  const cleaned = prompt.replace(/^(build|create|make|visuali[sz]e|show|a dashboard (for|of)?|chart)\b[:\s-]*/i, "").trim();
  const short = cleaned.split(/[.\n]/)[0]!.trim();
  if (short.length === 0) return undefined;
  return short.length > 70 ? `${textStart(short, 67)}…` : short.charAt(0).toUpperCase() + short.slice(1);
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
import { textStart } from "../../../society-text-cut.js";
