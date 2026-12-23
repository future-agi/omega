// The JSON text of the process table, kept between two saves of one store.
//
// A process holds an event for every model answer it paid for, and a save writes the whole table, so making that
// text took longer with every answer ever given. A record and its events never change once they are in the table: a
// change makes a new record that goes on with the same events. So a record that is still the same object has the same
// text, and a longer one needs only the text of its new events. The text is exactly what `JSON.stringify` gives.

import { liveSnapshotRecords } from "../process/transaction.js";
import type {
  AgentProcessEvent,
  AgentProcessKernelSnapshot,
  AgentProcessRecord,
} from "../../harness-os-process-kernel.js";

interface KeptText {
  readonly record: AgentProcessRecord;
  readonly text: string;
  /** Where the events stand in `text`, without their brackets. */
  readonly eventsFrom: number;
  readonly eventsTo: number;
}

/** What one save writes: the records, the text of each, and the text of the whole snapshot. */
export interface ProcessTableText {
  /** True when the records are the table's own, which never change; false for any other snapshot. */
  readonly live: boolean;
  readonly records: readonly AgentProcessRecord[];
  textOf(record: AgentProcessRecord): string;
  snapshot(): string;
}

export class ProcessTableTexts {
  private kept = new Map<string, KeptText>();

  read(snapshot: AgentProcessKernelSnapshot): ProcessTableText {
    const live = liveSnapshotRecords(snapshot);
    if (live === undefined) {
      // Not from a durable kernel, or somebody has read or edited it: its objects may change, so nothing is kept.
      return {
        live: false,
        records: snapshot.processes,
        textOf: (record) => JSON.stringify(record),
        snapshot: () => JSON.stringify(snapshot),
      };
    }
    const next = new Map<string, KeptText>();
    for (const record of live)
      next.set(record.ref.id, recordText(record, this.kept.get(record.ref.id)));
    this.kept = next;
    const textOf = (record: AgentProcessRecord): string => next.get(record.ref.id)!.text;
    return {
      live: true,
      records: live,
      textOf,
      snapshot: () => objectText(snapshot, "processes", () => `[${live.map(textOf).join(",")}]`),
    };
  }
}

/** True when `events` goes on where `earlier` stopped. */
export function continuesEvents(
  events: readonly AgentProcessEvent[],
  earlier: readonly AgentProcessEvent[],
): boolean {
  return (
    earlier.length <= events.length && earlier.every((event, index) => event === events[index])
  );
}

function recordText(record: AgentProcessRecord, kept: KeptText | undefined): KeptText {
  if (kept?.record === record) return kept;
  const goesOn = kept !== undefined && continuesEvents(record.events, kept.record.events);
  const known = goesOn ? kept.record.events.length : 0;
  let events = goesOn ? kept.text.slice(kept.eventsFrom, kept.eventsTo) : "";
  const added = record.events
    .slice(known)
    .map((event) => JSON.stringify(event))
    .join(",");
  if (added.length > 0) events += events.length > 0 ? `,${added}` : added;
  let eventsFrom = 0;
  const text = objectText(record, "events", (before) => {
    eventsFrom = before + 1;
    return `[${events}]`;
  });
  return { record, text, eventsFrom, eventsTo: eventsFrom + events.length };
}

/** `JSON.stringify(value)` for a plain object, with the text of one field given: `field` is told how much stands before it. */
function objectText(value: object, name: string, field: (before: number) => string): string {
  let text = "{";
  for (const key of Object.keys(value)) {
    const start = `${text.length > 1 ? "," : ""}${JSON.stringify(key)}:`;
    if (key === name) {
      text += start;
      text += field(text.length);
      continue;
    }
    const part = JSON.stringify((value as Record<string, unknown>)[key]) as string | undefined;
    if (part !== undefined) text += start + part;
  }
  return `${text}}`;
}
