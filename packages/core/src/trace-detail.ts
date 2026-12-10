/**
 * TRACE-FI — RUN CONTENT BESIDE THE TRACE, NEVER INSIDE IT.
 *
 * Trace events carry ids, counts and labels, not the conversation: `model.requested` holds the shape
 * of the request, `tool.started` the tool's name. That is deliberate, because every sink sees event
 * data (the in-memory store `/why` reads, the trace file, the OTLP egress), and prompts do not belong
 * in all of them.
 *
 * A content-shipping exporter (Future AGI) still needs the prompt, the answer and the tool input and
 * output. This module is the side table that carries them: the runtime attaches a
 * {@link TraceEventDetail} to the event OBJECT it records, and only a consumer that asks reads it
 * back. Event data, and so every other sink, stays byte-identical.
 *
 * NOTHING IS KEPT UNLESS SOMEONE ASKED. The runtime builds a detail only while at least one consumer
 * is registered ({@link registerTraceEventDetailConsumer}); otherwise `withTraceEventDetail` returns the
 * event untouched and never calls the builder, so a process without one pays nothing. The table is a
 * `WeakMap` keyed by the event, so a detail dies with its event. Exclusive details are released as
 * soon as they are used; shared details stay until their event is collected, so one destination
 * cannot erase another destination's content.
 *
 * Public for in-process consumers: registerTraceEventDetailConsumer, traceEventDetail and TraceEventDetail.
 */

import type { ContentPart, JsonObject, JsonValue, Message, ToolCall, TraceEvent } from "./types.js";

/** Content the runtime attaches to one trace event. Which fields are set depends on the event kind. */
export interface TraceEventDetail {
  /** `run.started`: the agent's human-readable name. */
  readonly agentName?: string;
  /** `run.started`: the user the run acts for. */
  readonly userId?: string;
  /** `run.started`: the user turn. */
  readonly input?: string | readonly ContentPart[];
  /** `run.finished`: the final answer. */
  readonly output?: string | readonly ContentPart[];
  /** `model.requested`: the messages sent to the provider, oldest first. */
  readonly messages?: readonly Message[];
  /** `model.requested`: the sampling temperature, when the agent sets one. */
  readonly temperature?: number;
  /** `model.responded`: what the model returned. */
  readonly response?: {
    readonly content: string | readonly ContentPart[];
    readonly toolCalls?: readonly ToolCall[];
  };
  /** `tool.started`: the arguments the call runs with: the model's, a `beforeTool` middleware's edit, or an approver's edit. `tool.approval.resolved`: the approver's edit. */
  readonly arguments?: JsonObject;
  /** `tool.started`: the tool's description. */
  readonly toolDescription?: string;
  /** `tool.finished`: the tool's result content. */
  readonly result?: JsonValue;
  /** `tool.finished`: the tool's error, on a failed call. */
  readonly error?: string;
  /** `tool.started` and `tool.approval.resolved`, when an approval edited the call: the arguments the approver was shown. */
  readonly originalArguments?: JsonObject;
}

const details = new WeakMap<TraceEvent, { detail: TraceEventDetail; shared: boolean }>();
const consumers = new Set<(event: TraceEvent) => boolean>();

/** True while a consumer is registered; an individual event may still be outside every consumer's scope. */
export function traceEventDetailWanted(): boolean {
  return consumers.size > 0;
}

/**
 * Registers a consumer of event details, optionally restricted to events on its route.
 * A builder runs only when at least one registered consumer accepts its event.
 *
 * @returns A function that unregisters this consumer. Calling it more than once has no further effect.
 */
export function registerTraceEventDetailConsumer(accept: (event: TraceEvent) => boolean = () => true): () => void {
  const consumer = (event: TraceEvent): boolean => accept(event);
  consumers.add(consumer);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    consumers.delete(consumer);
  };
}

/**
 * Attaches a detail to an event when a consumer is registered. `build` runs only then, so the
 * runtime can pass a closure without paying for it in a process that ships no content. A builder
 * that throws attaches nothing: telemetry never fails a run.
 *
 * @returns The same event object.
 */
export function withTraceEventDetail(event: TraceEvent, build: () => TraceEventDetail): TraceEvent {
  try {
    const count = [...consumers].filter((accept) => accept(event)).length;
    if (count === 0) return event;
    details.set(event, { detail: redactTracePayload(build()), shared: count > 1 });
  } catch {
    // Nothing to attach; the event itself is unaffected.
  }
  return event;
}

/** The detail attached to an event, if any. */
export function traceEventDetail(event: TraceEvent): TraceEventDetail | undefined {
  return details.get(event)?.detail;
}

/** Releases exclusive content after use; shared content dies with its event. */
export function releaseTraceEventDetail(event: TraceEvent): void {
  const entry = details.get(event);
  if (entry === undefined) return;
  // A consumer may have registered after capture. Once shared, never infer ownership from a
  // later consumer count: exporters can close before exporting, or export the same events twice.
  if (consumers.size > 1) entry.shared = true;
  if (!entry.shared) details.delete(event);
}

import { redactTracePayload } from "./trace-payload-redaction.js";
