/**
 * The order a realtime replay reads its events in. Events are merged by instant (not by text: ISO strings with
 * different offsets do not sort by time), a tie keeps the recorded order, an event whose timestamp cannot be read
 * keeps its recorded place (it takes the instant of the event before it), and a retransmitted event (an id seen
 * before) is read once. An event with no data object reads as one with empty data.
 */

import type { JsonObject } from "./types.js";

interface OrderableRealtimeEvent {
  readonly id: string;
  readonly timestamp: string;
  readonly data: JsonObject;
}

/** The events in replay order, each id once. */
export function orderRealtimeReplayEvents<T extends OrderableRealtimeEvent>(events: readonly T[]): T[] {
  const seen = new Set<string>();
  const keyed: Array<{ readonly event: T; readonly at: number; readonly position: number }> = [];
  let previous = Number.NEGATIVE_INFINITY;
  for (const raw of events) {
    if (typeof raw?.id === "string" && seen.has(raw.id)) continue;
    if (typeof raw?.id === "string") seen.add(raw.id);
    const event = isObject(raw.data) ? raw : { ...raw, data: {} as JsonObject };
    const parsed = typeof event.timestamp === "string" ? Date.parse(event.timestamp) : Number.NaN;
    const at = Number.isFinite(parsed) ? parsed : previous;
    previous = at;
    keyed.push({ event, at, position: keyed.length });
  }
  return keyed.sort((a, b) => a.at - b.at || a.position - b.position).map((item) => item.event);
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
