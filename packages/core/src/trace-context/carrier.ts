/**
 * Reading and writing the three W3C context headers on a request: `traceparent`, `tracestate` and
 * `baggage`, by any letter case.
 *
 * One concern: the carrier. The grammars are in `traceparent.ts`, `tracestate.ts` and `baggage.ts`; how
 * a run uses what was read (which callers are trusted, how it parents the run's root span) is the
 * runtime API's decision, not this module's.
 *
 * {@link omegaTraceparent} writes the header for an Omega span with the ids the Future AGI and OTLP
 * exporters put on the wire (`toOtlpWireId`), so a service the run calls joins the same trace.
 *
 * Pure: no I/O.
 */

import { toOtlpWireId } from "../otel-egress.js";
import { formatBaggage, parseBaggage, type BaggageEntry } from "./baggage.js";
import { formatTraceparent, parseTraceparent, type TraceParent } from "./traceparent.js";
import { formatTracestate, limitTracestate, parseTracestate, type TraceStateEntry } from "./tracestate.js";

/** Request headers as Node (`IncomingHttpHeaders`), a plain object or a Fetch `Headers` gives them. */
export type TraceContextHeaderSource =
  | Readonly<Record<string, string | readonly string[] | undefined>>
  | { get(name: string): string | null };

/** What a request carried. */
export interface TraceContext {
  /** Absent when the request had no valid `traceparent`: start a new trace. */
  readonly traceparent?: TraceParent;
  /** Empty without a valid `traceparent`, as the spec requires. */
  readonly tracestate: readonly TraceStateEntry[];
  /** Read whether or not `traceparent` was valid: baggage is its own header. */
  readonly baggage: readonly BaggageEntry[];
}

/** What {@link injectTraceContext} writes. */
export interface TraceContextOutgoing {
  readonly traceparent: string;
  readonly tracestate?: readonly TraceStateEntry[];
  readonly baggage?: readonly BaggageEntry[];
}

/**
 * Reads the W3C context from request headers.
 *
 * A `traceparent` sent twice is invalid. `tracestate` is read only beside a valid `traceparent`, an
 * invalid one is discarded whole, and a valid one is shortened to 512 characters (`limitTracestate`). Node joins a repeated `tracestate` or `baggage` header with `, `,
 * which is the same list.
 */
export function extractTraceContext(headers: TraceContextHeaderSource): TraceContext {
  const traceparent = parseTraceparent(header(headers, "traceparent"));
  const tracestate = traceparent === undefined ? [] : limitTracestate(parseTracestate(header(headers, "tracestate")) ?? []);
  const baggage = parseBaggage(header(headers, "baggage"));
  return { ...(traceparent !== undefined ? { traceparent } : {}), tracestate, baggage };
}

/**
 * Writes the W3C headers for an outgoing request into `target` (lowercase names) and returns it. An
 * empty `tracestate` or `baggage` is not written.
 */
export function injectTraceContext(target: Record<string, string>, outgoing: TraceContextOutgoing): Record<string, string> {
  target.traceparent = outgoing.traceparent;
  const tracestate = outgoing.tracestate === undefined ? "" : formatTracestate(outgoing.tracestate);
  if (tracestate !== "") target.tracestate = tracestate;
  const baggage = outgoing.baggage === undefined ? "" : formatBaggage(outgoing.baggage);
  if (baggage !== "") target.baggage = baggage;
  return target;
}

/**
 * The `traceparent` for an Omega span, with the wire ids Omega's exporters send for that trace and
 * span, so the receiver's spans land in the same trace in Future AGI.
 *
 * @param traceId - The Omega trace id (`TraceEvent.traceId`).
 * @param spanId - The Omega span id of the caller's span (`OTelGenAISpan.spanId`).
 * @param sampled - Whether the trace is recorded. @default true
 */
export function omegaTraceparent(traceId: string, spanId: string, sampled = true): string {
  return formatTraceparent({ traceId: toOtlpWireId(traceId, 32), parentId: toOtlpWireId(spanId, 16), traceFlags: sampled ? 1 : 0 });
}

function header(headers: TraceContextHeaderSource, name: string): string | readonly string[] | undefined {
  if (typeof (headers as { get?: unknown }).get === "function") {
    const value = (headers as { get(name: string): string | null }).get(name);
    return value ?? undefined;
  }
  const record = headers as Readonly<Record<string, string | readonly string[] | undefined>>;
  const found = Object.keys(record).filter((key) => key.toLowerCase() === name && record[key] !== undefined);
  if (found.length === 0) return undefined;
  if (found.length === 1) return record[found[0]!];
  // The same header under two spellings is the header sent twice.
  return found.flatMap((key) => {
    const value = record[key];
    return value === undefined ? [] : typeof value === "string" ? [value] : [...value];
  });
}
