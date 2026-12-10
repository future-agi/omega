import { ownField } from "../internal/own-fields.js";
import type { MemoryAsOf } from "../types.js";

/** Planner-only preview: no search, admission, ranking, persistence, clock or model calls. */
export interface TemporalInterval {
  readonly start: string;
  readonly end: string;
  readonly startInclusive: true;
  readonly endInclusive: boolean;
  readonly precision: "instant" | "day" | "month" | "year";
  readonly uncertain: boolean;
}
export interface TemporalEventAnchor {
  readonly label: string;
  readonly sourceId: string;
  readonly interval: TemporalInterval;
}
export interface TemporalQueryOptions {
  readonly mode?: "off" | "deterministic";
  readonly reference?: string | undefined;
  /** Only the explicit UTC calendar is supported; other calendars fall back unchanged. */
  readonly timezone?: string;
  readonly asOf?: MemoryAsOf;
  readonly exactLookup?: boolean;
  readonly composeExact?: boolean;
  readonly anchors?: readonly TemporalEventAnchor[];
}
interface PlanEvidence {
  readonly text: string;
  readonly reason: string;
  readonly source: "caller" | "deterministic";
  readonly reference?: { readonly instant: string; readonly timezone: "UTC"; readonly source: "caller" };
  readonly spans: readonly { readonly start: number; readonly end: number; readonly text: string }[];
  /** Temporal uncertainty never introduces a predicate requiring a timestamp. */
  readonly unknownTime: "retain";
}
export type TemporalQueryPlan = PlanEvidence & (
  | { readonly kind: "passthrough"; readonly intent: "off" | "exact-lookup" | "current-state" | "explicit-as-of"; readonly asOf?: MemoryAsOf }
  | { readonly kind: "state-as-of"; readonly intent: "historical-state" | "past-belief"; readonly asOf: Required<MemoryAsOf> }
  | { readonly kind: "event-range"; readonly intent: "event-before" | "event-after"; readonly relation: "before" | "after";
      readonly inclusive: false; readonly bound: TemporalInterval; readonly anchorSourceId?: string;
      readonly execution: "event-range-not-executed" }
  | { readonly kind: "unresolved"; readonly intent: "unknown" | "state-period"; readonly period?: TemporalInterval }
);

/** Strict UTC timestamps only: round trip rejects overflow days, leap seconds and 24:00. */
function instant(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) || Number(value.slice(0, 4)) < 1) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === (value.includes(".") ? value : value.replace("Z", ".000Z"));
}
function iso(date: Date): string {
  return date.toISOString().replace(".000Z", "Z");
}
function period(token: string): TemporalInterval | undefined {
  if (!/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(token)) return undefined;
  const precision = token.length === 4 ? "year" : token.length === 7 ? "month" : "day";
  const start = `${token}${precision === "year" ? "-01-01" : precision === "month" ? "-01" : ""}T00:00:00Z`;
  if (!instant(start)) return undefined;
  const next = new Date(start);
  if (precision === "year") next.setUTCFullYear(next.getUTCFullYear() + 1);
  else if (precision === "month") next.setUTCMonth(next.getUTCMonth() + 1);
  else next.setUTCDate(next.getUTCDate() + 1);
  const end = iso(next);
  return instant(end) ? { start, end, startInclusive: true, endInclusive: false, precision, uncertain: false } : undefined;
}
function point(value: string): TemporalInterval {
  return { start: value, end: value, startInclusive: true, endInclusive: true, precision: "instant", uncertain: false };
}
function validAnchor(anchor: TemporalEventAnchor): boolean {
  const range = anchor.interval;
  if (!anchor.sourceId || anchor.sourceId.length > 256 || !range || !instant(range.start) || !instant(range.end)) return false;
  const start = Date.parse(range.start), end = Date.parse(range.end);
  if (range.startInclusive !== true || typeof range.endInclusive !== "boolean" || typeof range.uncertain !== "boolean") return false;
  if (range.precision === "instant") return start === end && range.endInclusive && !range.uncertain;
  if (!["day", "month", "year"].includes(range.precision) || start >= end || range.endInclusive) return false;
  // Coarse anchors may span several periods, but may not claim finer boundary precision.
  const aligned = (value: string) => {
    if (!/T00:00:00(?:\.000)?Z$/.test(value)) return false;
    if (range.precision === "month") return value.slice(8, 10) === "01";
    if (range.precision === "year") return value.slice(5, 10) === "01-01";
    return true;
  };
  return aligned(range.start) && aligned(range.end);
}

/**
 * Closed grammar, intentionally not a natural-language date guesser. Only generated state plans
 * carry both axes. Current, exact, off and explicit-asOf requests preserve caller behavior.
 * Event ranges are diagnostics only; an authorized occurrence-capable caller is still required.
 */
export function planTemporalQuery(text: string, options: TemporalQueryOptions = {}): TemporalQueryPlan {
  const base: PlanEvidence = { text, reason: "", source: "caller", spans: [], unknownTime: "retain" };
  const asOf = ownField(options, "asOf");
  const passthrough = (intent: "off" | "exact-lookup" | "explicit-as-of", reason: string): TemporalQueryPlan => ({
    ...base, kind: "passthrough", intent, reason, ...(asOf === undefined ? {} : { asOf })
  });
  if (options.mode === undefined || options.mode === "off") return passthrough("off", "opt-in-disabled");
  if (asOf !== undefined) return passthrough("explicit-as-of", asOf.transactionTime === undefined
    ? "caller-as-of-defaults-transaction-to-valid" : "caller-as-of");
  const unresolved = (reason: string): TemporalQueryPlan => ({ ...base, kind: "unresolved", intent: "unknown", reason });
  if (text.length > 4096) return unresolved("query-too-long");
  if (!options.composeExact && (options.exactLookup || /^["'].*["']$/s.test(text) || /^[\w./:@-]+$/.test(text))) {
    return passthrough("exact-lookup", "exact-lookup-preserved");
  }
  if (options.timezone !== "UTC") return unresolved("unsupported-timezone");
  if (options.reference === undefined || !instant(options.reference)) return unresolved("invalid-reference");
  const reference = options.reference;
  const evidence: PlanEvidence = { ...base, source: "deterministic", reference: { instant: reference, timezone: "UTC", source: "caller" } };
  const parse = (query: string, offset: number): TemporalQueryPlan => {
    const matched = { ...evidence, spans: [{ start: offset, end: offset + query.length, text: query }] };
    const unknown = (reason: string): TemporalQueryPlan => ({ ...evidence, kind: "unresolved", intent: "unknown", reason });
    if (/\b(?:or|and|maybe|perhaps|around|approximately)\b/i.test(query)) return unknown("ambiguous-query");
    const state = (intent: "historical-state" | "past-belief", validTime: string, transactionTime: string): TemporalQueryPlan => ({
      ...matched, kind: "state-as-of", intent, reason: "explicit-instant", asOf: { validTime, transactionTime }
    });
    const statePeriod = (range: TemporalInterval): TemporalQueryPlan => ({
      ...matched, kind: "unresolved", intent: "state-period", reason: "state-period-not-executed", period: range
    });
    if (/^what is .+ now\?$/i.test(query)) return { ...matched, kind: "passthrough", intent: "current-state", reason: "current-query-preserved" };
    const historical = /^what held at (\S+?)(?: according to what is known (?:now|at N))?\?$/i.exec(query);
    if (historical) {
      const when = historical[1]!;
      if (instant(when)) return state("historical-state", when, reference);
      const range = period(when);
      return range ? statePeriod(range) : unknown("invalid-or-unsupported-time");
    }
    if (/^what held last month\?$/i.test(query)) {
      const previous = new Date(`${reference.slice(0, 7)}-01T00:00:00Z`);
      previous.setUTCMonth(previous.getUTCMonth() - 1);
      const range = period(iso(previous).slice(0, 7));
      return range ? statePeriod(range) : unknown("invalid-or-unsupported-time");
    }
    const belief = /^what did we believe at (\S+) about (?:(?!\b(?:at|then|before|after)\b).)+? (then|at (\S+))\?$/i.exec(query);
    if (belief) {
      const tx = belief[1]!, vt = belief[3] ?? tx;
      return instant(tx) && instant(vt) ? state("past-belief", vt, tx) : unknown("invalid-or-unsupported-time");
    }
    const event = /^(?:did (?:(?!\b(?:occur|before|after)\b).)+ occur|what happened) (before|after) ((?:(?!\b(?:occur|before|after)\b).)+?)\?$/i.exec(query);
    if (event) {
      const relation = event[1]!.toLowerCase() as "before" | "after";
      const token = event[2]!;
      let bound = instant(token) ? point(token) : period(token);
      let anchorSourceId: string | undefined;
      if (!bound) {
        const anchors = options.anchors ?? [];
        if (anchors.length > 16) return unknown("invalid-event-anchor");
        const matches = anchors.filter(anchor => anchor.label === token);
        const anchor = matches[0];
        if (matches.length !== 1 || !anchor || !validAnchor(anchor)) return unknown("missing-or-invalid-event-anchor");
        bound = { ...anchor.interval };
        anchorSourceId = anchor.sourceId;
      }
      return { ...matched, kind: "event-range", intent: relation === "before" ? "event-before" : "event-after", relation,
        reason: "event-range-not-executed", execution: "event-range-not-executed", inclusive: false, bound,
        ...(anchorSourceId === undefined ? {} : { anchorSourceId }) };
    }
    return unknown("unsupported-or-ambiguous-query");
  };
  return parse(text, 0);
}
