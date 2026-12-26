// The JSON text of the process table, kept between two saves of one store.
//
// A process holds an event for every model answer it paid for, and a save writes the whole table, so making that
// text took longer with every answer ever given. A record and its events never change once they are in the table: a
// change makes a new record that goes on with the same events. So the text of each is kept. Only free-form metadata
// and the memory scope may be edited where they are: their text is made again at every save, so the edit is saved.
// The text is exactly what `JSON.stringify` gives, or what the `toJson` of a store gives.

import { cloneRecord } from "../process/snapshot.js";
import { liveSnapshotRecords } from "../process/transaction.js";
import type {
  AgentProcessEvent,
  AgentProcessKernelSnapshot,
  AgentProcessRecord,
} from "../../harness-os-process-kernel.js";

/** The text of one record: what stands before its events, the text of each event, and what stands after them. */
export interface ProcessRecordText {
  readonly before: string;
  readonly events: readonly string[];
  readonly after: string;
}

/** What one save writes: the records, the text of each, and the text of the whole snapshot. */
export interface ProcessTableText {
  readonly records: readonly AgentProcessRecord[];
  textOf(record: AgentProcessRecord): ProcessRecordText;
  snapshot(): string;
}

export class ProcessTableTexts {
  constructor(private readonly toJson: (value: unknown) => string = JSON.stringify) {}
  private readonly events = new WeakMap<
    AgentProcessEvent,
    { readonly editableText: string; readonly text: string }
  >();
  private readonly records = new WeakMap<
    AgentProcessRecord,
    { readonly editableText: string; readonly before: string; readonly after: string }
  >();

  read(snapshot: AgentProcessKernelSnapshot): ProcessTableText {
    const live = liveSnapshotRecords(snapshot);
    if (live === undefined) {
      // Not the records of a process table but copies somebody may edit, so nothing is kept.
      return {
        records: snapshot.processes,
        textOf: (record) => ({
          ...around(record, "events", this.toJson),
          events: record.events.map((event) => this.toJson(event)),
        }),
        snapshot: () => this.toJson(snapshot),
      };
    }
    const texts = new Map(live.map((record) => [record, this.recordText(record)]));
    return {
      records: live,
      textOf: (record) => texts.get(record)!,
      snapshot: () => {
        const { before, after } = around(snapshot, "processes", this.toJson);
        return before + [...texts.values()].map(joinRecordText).join(",") + after;
      },
    };
  }

  private recordText(record: AgentProcessRecord): ProcessRecordText {
    const events = record.events.map((event) => this.eventText(event));
    const { ref, identity, metadata, memoryScopeRef } = record;
    const editable = [metadata, identity.metadata, ref.metadata, memoryScopeRef].filter(
      (value) => value !== undefined,
    );
    // The copy refuses what a snapshot cannot hold, such as a function, as `snapshotKernel` does.
    const editableText = editable.length > 0 ? JSON.stringify(structuredClone(editable)) : "";
    let own = this.records.get(record);
    if (own?.editableText !== editableText) {
      const plain = editable.length > 0 ? cloneRecord({ ...record, events: [] }) : record;
      own = { editableText, ...around(plain, "events", this.toJson) };
      this.records.set(record, own);
    }
    return { before: own.before, events, after: own.after };
  }

  private eventText(event: AgentProcessEvent): string {
    const { type, metadata } = event;
    // A charge holds its `sourceId` and `delta`, which are the kernel's own; anything more comes from a program.
    const editable =
      metadata !== undefined && (type !== "spend_recorded" || Object.keys(metadata).length !== 2);
    const editableText = editable ? JSON.stringify(metadata) : "";
    let own = this.events.get(event);
    if (own?.editableText !== editableText) {
      own = { editableText, text: this.toJson(event) };
      this.events.set(event, own);
    }
    return own.text;
  }
}

export function joinRecordText({ before, events, after }: ProcessRecordText): string {
  return before + events.join(",") + after;
}

export function sameRecordText(one: ProcessRecordText, other: ProcessRecordText): boolean {
  return (
    one.before === other.before &&
    one.after === other.after &&
    one.events.length === other.events.length &&
    continuesEvents(one, other)
  );
}

/** True when the events of `text` go on where those of `earlier` stopped. */
export function continuesEvents(text: ProcessRecordText, earlier: ProcessRecordText): boolean {
  return earlier.events.every((event, index) => event === text.events[index]);
}

/** `toJson(value)` without the items of its list `name`: what stands before the first and after the last. */
function around(
  value: object,
  name: string,
  toJson: (value: unknown) => string,
): { before: string; after: string } {
  const names = Object.keys(value);
  const at = names.indexOf(name);
  const fields = (some: readonly string[]): string =>
    toJson(
      Object.fromEntries(some.map((key) => [key, (value as Record<string, unknown>)[key]])),
    ).slice(1, -1);
  const before = fields(names.slice(0, at));
  const after = fields(names.slice(at + 1));
  return {
    before: `{${before}${before && ","}${JSON.stringify(name)}:[`,
    after: `]${after && ","}${after}}`,
  };
}
