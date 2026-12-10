import { performance } from "node:perf_hooks";
import { traceEventSpanId } from "./otel-genai-spans.js";
import { traceEvent } from "./tracing.js";
import { activeSpanContext, runWithActiveSpan } from "./trace-context/active-trace-headers.js";
import { customSpanData } from "./trace-context/custom-span-data.js";
import type { JsonObject } from "./types.js";

/**
 * Times application work under the active agent run, tool or custom span. Concurrent async branches
 * retain independent parents. Records one `span.custom` event through the run's existing trace sink
 * after the callback settles, with start/end timestamps, monotonic duration and OK/ERROR status.
 *
 * Outside an active agent run (including detached work whose scope closed), invokes `fn` without
 * recording. Always returns the callback's value or rethrows its original exception; exception text
 * is not recorded and a sink failure cannot replace the result. Await child spans before returning.
 *
 * Attributes are snapshotted, secret-masked JSON: at most 32 fields/items per container, depth 4,
 * 256 values, 128-character keys, 1024-character string values and 16,384 serialized characters.
 * Oversized/unreadable attributes are withheld or omitted, not passed through. JSON-looking strings
 * deeper than 64 containers are withheld before redaction. Names and keys are masked again after JSON
 * normalization and bounding; names are capped at 128 characters. OTel export applies its event-data
 * allowlist to custom attribute keys too.
 *
 * @param name - A short operation name; never put credentials in names or attributes.
 * @param fn - Synchronous or asynchronous application work.
 * @returns The callback's result, after recording the completed span.
 */
export function withCustomSpan<T>(name: string, fn: () => T | Promise<T>): Promise<T>;
/** Times application work with the optional JSON attributes described by {@link withCustomSpan}. */
export function withCustomSpan<T>(name: string, attributes: JsonObject | undefined, fn: () => T | Promise<T>): Promise<T>;
export async function withCustomSpan<T>(
  name: string, attributesOrFn: JsonObject | undefined | (() => T | Promise<T>), callback?: () => T | Promise<T>
): Promise<T> {
  const fn = typeof attributesOrFn === "function" ? attributesOrFn : callback!;
  const parent = activeSpanContext();
  if (parent === undefined) return fn();
  const safe = customSpanData(name, typeof attributesOrFn === "function" ? undefined : attributesOrFn);
  const started = Date.now();
  const clock = performance.now();
  const event = traceEvent(parent.traceId, parent.runId, "span.custom", {});
  let status: "OK" | "ERROR" = "OK";
  return runWithActiveSpan(traceEventSpanId(event), async () => {
    try { return await fn(); }
    catch (error) { status = "ERROR"; throw error; }
    finally {
      const endTime = new Date(Math.max(started, Date.now())).toISOString();
      await parent.record({ ...event, timestamp: endTime, data: {
        ...safe, parentSpanId: parent.spanId, startTime: new Date(started).toISOString(), endTime,
        durationMs: Math.max(0, performance.now() - clock), status
      } });
    }
  });
}
