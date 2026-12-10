import { toOpenTelemetryGenAISpans, type OTelGenAISpan } from "./tracing.js";
import { GEN_AI_DOUBLE_ATTRIBUTES } from "./runtime-model-response-telemetry.js";
import type { JsonObject, JsonValue, TraceEvent } from "./types.js";

/**
 * OTLP wire-format trace export (`omega-otel-export/v0`).
 *
 * Omega already records rich, GenAI-semantic spans (see `tracing.ts`), but those span objects use
 * ISO-8601 timestamp strings and a string status enum — convenient internally, but NOT the shape any
 * standard observability backend ingests. Every serious adopter expects to point their existing
 * collector at an agent and see traces, instead of being locked into a bespoke viewer. This module is
 * the missing seam: a pure, deterministic transform from Omega trace events to the OpenTelemetry
 * Protocol (OTLP) span shape — `traceId`, `spanId`, `parentSpanId`, `name`, `startTimeUnixNano`,
 * `endTimeUnixNano`, numeric `kind`, OTLP `status`, and key/value `attributes` — so the same trace can
 * be shipped to any OTLP-compatible backend or vendor without re-instrumenting the runtime.
 *
 * Design constraints honored:
 *   - Pure data->data: no I/O, no network, no wall-clock. Every timestamp is derived from the event's
 *     own ISO timestamp, so the same events always produce byte-identical spans (deterministic).
 *   - Composes, never reimplements: the canonical event->span mapping (parent linkage, started/finished
 *     pairing, model/tool/point spans) lives in `tracing.ts` and is consumed read-only here. This module
 *     only re-encodes the already-mapped spans into the OTLP wire shape.
 *   - Faithful to OTLP: span kind and status use the protocol's numeric enums; attributes use the
 *     `KeyValue`/`AnyValue` envelope; 64-bit unix-nano timestamps are emitted as decimal strings
 *     (the OTLP JSON encoding for `fixed64`) so precision is never lost to IEEE-754.
 */

export const OMEGA_OTEL_EXPORT_PROTOCOL = "omega-otel-export/v0" as const;

/** OTLP span kind enum (subset Omega emits). https://opentelemetry.io/docs/specs/otlp/ */
export const OTLP_SPAN_KIND = {
  UNSPECIFIED: 0,
  INTERNAL: 1,
  SERVER: 2,
  CLIENT: 3,
  PRODUCER: 4,
  CONSUMER: 5
} as const;

/** OTLP status code enum. */
export const OTLP_STATUS_CODE = {
  UNSET: 0,
  OK: 1,
  ERROR: 2
} as const;

/** An OTLP `AnyValue` — the typed scalar/array/kv envelope OTLP uses for attribute values. */
export type OtlpAnyValue =
  | { readonly stringValue: string }
  | { readonly boolValue: boolean }
  | { readonly intValue: string }
  | { readonly doubleValue: number }
  | { readonly arrayValue: { readonly values: OtlpAnyValue[] } }
  | { readonly kvlistValue: { readonly values: OtlpKeyValue[] } };

/** An OTLP `KeyValue` pair. */
export interface OtlpKeyValue {
  /** The attribute name. */
  readonly key: string;
  /** The typed attribute value. */
  readonly value: OtlpAnyValue;
}

/** An OTLP `Status`. `message` is present only when non-empty. */
export interface OtlpStatus {
  /** `0` unset, `1` OK, `2` error (see `OTLP_STATUS_CODE`). */
  readonly code: (typeof OTLP_STATUS_CODE)[keyof typeof OTLP_STATUS_CODE];
  /** The error text from a failed run, when there is one. */
  readonly message?: string;
}

/** A span event in OTLP wire shape (the per-span timeline entries Omega attaches to root/tool spans). */
export interface OtlpSpanEvent {
  /** The event name, such as `omega.tool.started`. */
  readonly name: string;
  /**
   * Event time in nanoseconds since the Unix epoch, as a decimal string. `"0"` when the source
   * timestamp does not parse.
   */
  readonly timeUnixNano: string;
  /** The event's data, encoded as OTLP key/value pairs. */
  readonly attributes: OtlpKeyValue[];
}

/**
 * A single OTLP-shaped span. Field names and value encodings follow the OTLP/JSON span message: 64-bit
 * times are decimal strings of nanoseconds, `kind`/`status.code` are numeric enums, and `attributes` is
 * a `KeyValue` list. `parentSpanId` is omitted for root spans (a span with no parent).
 */
export interface OtlpSpan {
  /**
   * The trace id, unchanged. `OtelEgressSink` preserves valid W3C ids and hashes local ids to the
   * 32-hex-digit OTLP form before posting.
   */
  readonly traceId: string;
  /**
   * Omega's span id, unchanged. `OtelEgressSink` hashes it to the 16-hex-digit OTLP form before
   * posting.
   */
  readonly spanId: string;
  /** The parent span id. Absent on a root span. */
  readonly parentSpanId?: string;
  /** Validated W3C tracestate; omitted when the caller supplied none or it was invalid. */
  readonly traceState?: string;
  /** The span name, as in `OTelGenAISpan.name`. */
  readonly name: string;
  /** `3` (client) for model calls, `1` (internal) for everything else. */
  readonly kind: (typeof OTLP_SPAN_KIND)[keyof typeof OTLP_SPAN_KIND];
  /** Start time in nanoseconds since the Unix epoch, as a decimal string. */
  readonly startTimeUnixNano: string;
  /**
   * End time in nanoseconds since the Unix epoch, as a decimal string. Equal to the start for a span
   * that never finished.
   */
  readonly endTimeUnixNano: string;
  /**
   * Span attributes as OTLP key/value pairs. Nothing is filtered here; `OtelEgressSink` applies its
   * allowlist before posting.
   */
  readonly attributes: OtlpKeyValue[];
  /** The span status. */
  readonly status: OtlpStatus;
  /** Timeline entries, present on root and tool spans. */
  readonly events?: OtlpSpanEvent[];
}

/**
 * Transform a list of Omega trace events into OTLP-shaped spans.
 *
 * Pure and deterministic: the same events always yield the same spans. Parent linkage, span identity,
 * and started/finished pairing are inherited from the canonical mapping in `tracing.ts`; this function
 * only re-encodes the result into the OTLP wire shape. A run that produced N mappable Omega spans yields
 * exactly N OTLP spans, preserving each span's `parentSpanId`.
 */
export function toOtelSpans(events: readonly TraceEvent[]): OtlpSpan[] {
  return toOpenTelemetryGenAISpans(events).map(encodeSpan);
}

function encodeSpan(span: OTelGenAISpan & Pick<OtlpSpan, "traceState">): OtlpSpan {
  const start = isoToUnixNano(span.startTime);
  const end = isoToUnixNano(span.endTime);
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId !== undefined ? { parentSpanId: span.parentSpanId } : {}),
    ...(span.traceState !== undefined ? { traceState: span.traceState } : {}),
    name: span.name,
    kind: span.kind === "CLIENT" ? OTLP_SPAN_KIND.CLIENT : OTLP_SPAN_KIND.INTERNAL,
    startTimeUnixNano: start,
    // OTLP requires endTimeUnixNano >= startTimeUnixNano; a never-finished span (UNSET) carries
    // end===start from the upstream mapping, which already satisfies the invariant.
    endTimeUnixNano: end,
    attributes: encodeAttributes(span.attributes),
    status: encodeStatus(span.status),
    ...(span.events
      ? {
          events: span.events.map((event) => ({
            name: event.name,
            timeUnixNano: isoToUnixNano(event.timestamp),
            attributes: encodeAttributes(event.attributes ?? {})
          }))
        }
      : {})
  };
}

function encodeStatus(status: OTelGenAISpan["status"]): OtlpStatus {
  const code =
    status.code === "ERROR"
      ? OTLP_STATUS_CODE.ERROR
      : status.code === "OK"
        ? OTLP_STATUS_CODE.OK
        : OTLP_STATUS_CODE.UNSET;
  return {
    code,
    ...(status.message !== undefined && status.message !== "" ? { message: status.message } : {})
  };
}

function encodeAttributes(attributes: JsonObject): OtlpKeyValue[] {
  return Object.entries(attributes).map(([key, value]) => ({ key, value: encodeAnyValue(value, key) }));
}

function encodeAnyValue(value: JsonValue, key = ""): OtlpAnyValue {
  if (typeof value === "string") {
    return { stringValue: value };
  }
  if (typeof value === "boolean") {
    return { boolValue: value };
  }
  if (typeof value === "number") {
    // OTLP distinguishes integers (fixed64 decimal string) from doubles.
    return Number.isInteger(value) && !GEN_AI_DOUBLE_ATTRIBUTES.has(key) ? { intValue: String(value) } : { doubleValue: value };
  }
  if (value === null) {
    // OTLP has no null AnyValue; the spec models absence as an empty AnyValue. Encode as empty string
    // so the key survives the round trip without claiming a misleading type.
    return { stringValue: "" };
  }
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map((item) => encodeAnyValue(item)) } };
  }
  return {
    kvlistValue: {
      values: Object.entries(value).map(([key, nested]) => ({ key, value: encodeAnyValue(nested, key) }))
    }
  };
}

/**
 * Convert an ISO-8601 timestamp to a decimal string of nanoseconds since the Unix epoch.
 *
 * `Date.parse` yields milliseconds; BigInt arithmetic keeps the 64-bit nanosecond value exact (well past
 * the IEEE-754 safe-integer ceiling). Unparseable timestamps map to "0" rather than throwing, so a single
 * malformed event cannot abort an entire export.
 */
function isoToUnixNano(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    return "0";
  }
  return (BigInt(ms) * 1_000_000n).toString();
}
