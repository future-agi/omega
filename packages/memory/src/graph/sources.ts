/**
 * Adapters from the two memory record types Omega actually has onto {@link MemoryGraphSource}.
 *
 * The index is deliberately ignorant of both: the harness-OS event log (`MemoryEvent` — governed,
 * hash-chained, tiered) and the runtime store (`MemoryRecord` — scoped, importance-weighted) are
 * different records on different surfaces, and a projection that hard-codes either can only ever
 * serve one of them. Keeping the coupling in this file is what lets ONE graph implementation serve
 * the TUI store and the managed log without a second copy drifting out of sync.
 *
 * Content serialization for events reuses `memoryEventContentText` from the read path rather than
 * re-deriving it, so what the graph indexes is exactly what the packer would put in context — a
 * memory can never be reachable by text that never reaches the model, or vice versa.
 */

import type { MemoryRecord } from "../types.js";
import type { MemoryEvent } from "../event-log/types.js";
import { memoryEventContentText } from "../read/packer.js";
import type { MemoryGraphSource } from "./types.js";

/**
 * One governed event as a graph source, or `undefined` when it carries no content to index
 * (control events, and content events with neither `text` nor `data`).
 */
export function memoryEventGraphSource(event: MemoryEvent): MemoryGraphSource | undefined {
  const text = memoryEventContentText(event);
  if (text === undefined) {
    return undefined;
  }
  return {
    id: event.id,
    text,
    ...(event.tags !== undefined ? { tags: event.tags } : {})
  };
}

/** Every indexable event in a list, in order, skipping content-less ones. */
export function memoryEventGraphSources(events: readonly MemoryEvent[]): readonly MemoryGraphSource[] {
  const sources: MemoryGraphSource[] = [];
  for (const event of events) {
    const source = memoryEventGraphSource(event);
    if (source !== undefined) {
      sources.push(source);
    }
  }
  return sources;
}

/** One runtime memory record as a graph source. */
export function memoryRecordGraphSource(record: MemoryRecord): MemoryGraphSource {
  return {
    id: record.id,
    text: record.content,
    ...(record.tags.length > 0 ? { tags: record.tags } : {})
  };
}

/** Every runtime memory record as a graph source, in order. */
export function memoryRecordGraphSources(records: readonly MemoryRecord[]): readonly MemoryGraphSource[] {
  return records.map(memoryRecordGraphSource);
}
