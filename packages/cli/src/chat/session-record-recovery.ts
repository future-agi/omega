/**
 * Keeps a running chat saved when its record is removed underneath it: a session limit can remove it when another
 * chat starts, or its files can be lost. The next transcript write then creates the record again from what is kept
 * here, under the same session id, and the live session moves to it. A record a person deleted, in this process or
 * another, is not brought back (`sessionRecordWasDeleted`).
 *
 * Only a record this process itself saved to is kept, without its transcript (the writer has that), and a
 * record this process deleted is dropped, so `/delete` stays final.
 */
import { randomUUID } from "node:crypto";
import type { DurableRunRecord, DurableRunStore, JsonObject } from "@omega/core";
import { liveChatSessionRef, switchLiveChatSession } from "./session-switch.js";

/** `metadata` key of the transcript (session-controls.ts), named here to leave it out of what is kept. */
const TRANSCRIPT_METADATA_KEY = "transcript";
/** A chat writes to one record at a time; a few more cover the sessions it just left. */
const KEPT_RECORDS = 4;

/** The id of a session whose record could not be made yet; its first save that works makes it. */
const UNSAVED = "chat-unsaved-";

/** What a record is made of. */
export type SessionRecordParts = Pick<DurableRunRecord, "agent" | "input" | "metadata">;

interface RecoveryState {
  readonly kept: Map<string, SessionRecordParts>;
  readonly replacements: Map<string, Promise<string>>;
  readonly deletedHere: Set<string>;
}

const states = new WeakMap<object, RecoveryState>();

function stateOf(store: object): RecoveryState {
  let state = states.get(store);
  if (state === undefined) {
    state = { kept: new Map(), replacements: new Map(), deletedHere: new Set() };
    states.set(store, state);
  }
  return state;
}

/** Keep what is needed to create `record` again. Called with the record a create, load or save returned. */
export function rememberSessionRecord(store: object, record: DurableRunRecord | undefined): void {
  // A `chat-ephemeral-` record was never saved: the chat already says so and keeps nothing.
  if (record?.id === undefined || record.id.startsWith("chat-ephemeral-")) return;
  keepParts(store, record.id, record);
}

/**
 * A session whose record cannot be made now (the disk is full). It has a place of its own at once, so its turns never
 * go into the record of the session before it; the next save that works makes the record. Returns the id until then.
 */
export function rememberUnsavedSession(store: object, parts: SessionRecordParts): string {
  const id = `${UNSAVED}${randomUUID()}`;
  keepParts(store, id, parts);
  return id;
}

export const isUnsavedSessionRecord = (recordId: string): boolean => recordId.startsWith(UNSAVED);

/** What is kept of a session's record; undefined when it is none of the last few of this chat. */
export function keptSessionParts(store: object, recordId: string): SessionRecordParts | undefined {
  return states.get(store)?.kept.get(recordId);
}

function keepParts(store: object, recordId: string, parts: SessionRecordParts): void {
  const { [TRANSCRIPT_METADATA_KEY]: _transcript, ...metadata } = parts.metadata ?? {};
  const { kept } = stateOf(store);
  kept.delete(recordId);
  kept.set(recordId, { agent: parts.agent, input: parts.input, metadata });
  for (const id of kept.keys()) {
    if (kept.size <= KEPT_RECORDS) break;
    kept.delete(id);
  }
}

/** This process deleted the record: a write still on its way must not bring it back. */
export function forgetSessionRecord(store: object, recordId: string): void {
  const state = stateOf(store);
  state.kept.delete(recordId);
  state.deletedHere.add(recordId);
}

/** Whether a person deleted the record from another process: `omega memory erase`, or `/delete` in another window. */
export function sessionRecordWasDeleted(store: object, recordId: string): boolean {
  const probe = store as { recordWasDeleted?(id: string): boolean };
  return typeof probe.recordWasDeleted === "function" && probe.recordWasDeleted(recordId);
}

export function sessionRecordDeletedHere(store: object, recordId: string): boolean {
  return states.get(store)?.deletedHere.has(recordId) === true;
}

/**
 * Save `metadata` (the transcript and its usage) again when the record is really gone from the store. Returns the
 * record id it is saved under now, or `undefined` when the record is still there or is not one to bring back.
 */
export async function saveRemovedSessionAgain(
  store: DurableRunStore,
  recordId: string,
  metadata: JsonObject,
): Promise<string | undefined> {
  const state = states.get(store);
  if (state === undefined || (await store.get(recordId)) !== undefined) return undefined;
  const replacement = state.replacements.get(recordId);
  if (replacement !== undefined) {
    const replacementId = await replacement;
    await store.update(replacementId, { metadata });
    return replacementId;
  }
  const kept = state.kept.get(recordId);
  if (kept === undefined) return undefined;
  const created = store
    .create({ agent: kept.agent, input: kept.input, metadata: { ...kept.metadata, ...metadata } })
    .then((record) => {
      rememberSessionRecord(store, record);
      return record.id;
    });
  state.replacements.set(recordId, created);
  try {
    const createdId = await created;
    state.kept.delete(recordId);
    const live = liveChatSessionRef(store);
    if (live?.recordId === recordId)
      switchLiveChatSession(store, { sessionId: live.sessionId, recordId: createdId });
    return createdId;
  } catch (error) {
    state.replacements.delete(recordId);
    throw error;
  }
}
