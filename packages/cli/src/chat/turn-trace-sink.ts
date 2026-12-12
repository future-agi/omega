/**
 * OMEGA-QA-046 — the per-turn trace `/why` attributes.
 *
 * One concern: slicing one turn's events out of the session-long runtime trace.
 *
 * `/why` needs two things: the turn's `RunOutput` and a trace sink holding THAT turn's events. Line
 * mode builds both (chat-command.ts slices the shared sink after every run). The Ink TUI declared
 * `lastRunOutput` and `lastTraceSink`, read them, and reset them — but never assigned either, so
 * `/why` answered `no trace available: run a turn first` after every completed turn, including turns
 * the operator had just watched render. It was repeating an instruction the operator had followed.
 *
 * Slicing from a start index (rather than draining) keeps the session trace intact for the RSI pass
 * that reads the same window, and keeps this additive: nothing about the turn itself changes.
 */

import { InMemoryTraceSink } from "@omega/core";

/**
 * Bounded event cap for interactive chat trace sinks (`liveRuntimeTrace`, `sharedTraceSink`,
 * and per-turn `/why` slices). Retains dozens of recent turns for `/why` and RSI without
 * allowing long 200+ turn TUI sessions to grow unboundedly in memory (OME-1587).
 */
export const CHAT_TRACE_SINK_MAX_EVENTS = 500;

/**
 * A fresh sink holding the events recorded since `startIndex`. Returns a sink even when the window
 * is empty: a completed turn IS attributable from its `RunOutput` alone, and returning `undefined`
 * there is what made `/why` claim no turn had been run.
 */
export function perTurnTraceSink(
  source: { readonly events: readonly unknown[] } | undefined,
  startIndex: number
): InMemoryTraceSink {
  const sink = new InMemoryTraceSink({ maxEvents: CHAT_TRACE_SINK_MAX_EVENTS });
  if (source === undefined) {
    return sink;
  }
  const from = Number.isSafeInteger(startIndex) && startIndex > 0 ? startIndex : 0;
  const slice = source.events.slice(from);
  const bounded = slice.length > CHAT_TRACE_SINK_MAX_EVENTS
    ? slice.slice(slice.length - CHAT_TRACE_SINK_MAX_EVENTS)
    : slice;
  for (const event of bounded) {
    sink.record(event as Parameters<InMemoryTraceSink["record"]>[0]);
  }
  return sink;
}
