// A checkpoint's state as callers read it: without `gotoRuns` and `gotoRun`, the list a thread command's goto leaves for the runner to
// schedule the goto's nodes as extra tasks and the marker its run line carries. They are scheduling input, not state a graph holds, so no
// read model shows them.
import type { JsonValue } from "@omega/studio-protocol";

export function publicCheckpointState<T extends JsonValue | undefined | null>(state: T): T {
  if (typeof state !== "object" || state === null || Array.isArray(state) || !(Object.hasOwn(state, "gotoRuns") || Object.hasOwn(state, "gotoRun"))) return state;
  const { gotoRuns: _list, gotoRun: _marker, ...rest } = state as Record<string, JsonValue>;
  return rest as T;
}

/** The state a plan reads: the goto line's `gotoRun` marker stays, and the list `gotoRuns` goes, since a fork does not carry the goto's list. */
export function planningCheckpointState<T extends JsonValue | undefined | null>(state: T): T {
  if (typeof state !== "object" || state === null || Array.isArray(state) || !Object.hasOwn(state, "gotoRuns")) return state;
  const { gotoRuns: _list, ...rest } = state as Record<string, JsonValue>;
  return rest as T;
}

/**
 * A stored run event as a stream serves it: every core checkpoint it carries has the public state. A checkpoint is known by the slot it
 * sits in, and not by its shape: an event's `checkpoint`, the `checkpoints` of a run output, and the same inside the `step` (or `steps`) of a
 * nested graph's `childRuns`. Everything else (a node's `output` and `input`, a step's data) is a graph's own value and is served as it is.
 * A tool call's start is served without the note, beside the call, that a person changed its arguments (calls/step-hooks.ts):
 * the chat reads that note from the stored event, and the published event has no field for it. The stored event is not changed.
 */
export function publicStreamEvent<T extends JsonValue>(event: T): T {
  return withoutEditNote(publicSlots(event)) as T;
}

function withoutEditNote(event: JsonValue): JsonValue {
  if (!isRecord(event) || event.kind !== "studio.tool.started" || !isRecord(event.metadata) || !Object.hasOwn(event.metadata, "argumentsEdited")) return event;
  const { argumentsEdited: _note, ...metadata } = event.metadata;
  return { ...event, metadata };
}

type Json = Record<string, JsonValue>;
const isRecord = (value: JsonValue | undefined): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

function publicCheckpoint(checkpoint: JsonValue): JsonValue {
  if (!isRecord(checkpoint) || !isRecord(checkpoint.state)) return checkpoint;
  const state = publicCheckpointState(checkpoint.state);
  return state === checkpoint.state ? checkpoint : { ...checkpoint, state };
}

/** `value` with the slots core fills with checkpoints (and the slots that hold child runs) made public. */
function publicSlots(value: JsonValue): JsonValue {
  if (!isRecord(value)) return value;
  let copy: Json | undefined;
  const set = (key: string, next: JsonValue) => { if (next !== value[key]) { copy ??= { ...value }; copy[key] = next; } };
  const each = (key: string, map: (item: JsonValue) => JsonValue) => {
    const list = value[key];
    if (!Array.isArray(list)) return;
    const mapped = list.map(map);
    if (mapped.some((item, index) => item !== list[index])) set(key, mapped);
  };
  if (value.checkpoint !== undefined) set("checkpoint", publicCheckpoint(value.checkpoint));
  each("checkpoints", publicCheckpoint);
  if (value.step !== undefined) set("step", publicSlots(value.step));
  each("steps", publicSlots);
  each("childRuns", publicSlots);
  return copy ?? value;
}
