// A conversation's metadata in the list (one concern, pure): which keys a person may edit, how edited text is read, and
// the list's key = value filter. The server stamps some keys on its own (the list of them is in `omega:stamped`) and
// puts them back on every save, so they are shown but never offered for editing.

import type { StudioThread } from "@omega/studio-protocol/client";

type JsonObject = StudioThread["metadata"];
type JsonValue = JsonObject[string];

/** The server-owned key that lists the metadata keys it stamped. */
export const STAMP_KEY = "omega:stamped";

export interface MetadataLine { readonly key: string; readonly text: string; readonly locked: boolean }
export type MetadataEdit = { readonly ok: true; readonly metadata: JsonObject } | { readonly ok: false; readonly message: string };

function stampedKeys(metadata: JsonObject): readonly string[] {
  const listed = Object.hasOwn(metadata, STAMP_KEY) ? metadata[STAMP_KEY] : undefined;
  // As the server reads it (studio threads/thread-stamp.ts stampedKeysOf): a list of strings only, else nothing is stamped.
  return Array.isArray(listed) && listed.every((key) => typeof key === "string") ? listed as string[] : [];
}

const isLocked = (metadata: JsonObject, key: string) => key === STAMP_KEY || stampedKeys(metadata).includes(key);

/** The keys a person may change: everything the server did not stamp. */
export function editableMetadata(metadata: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(metadata).filter(([key]) => !isLocked(metadata, key)));
}

/** Text that JSON would read as something (3, true, null) is shown in quotes, so it is not mistaken for that value. */
function readsAsJson(text: string): boolean {
  try { JSON.parse(text); return true; } catch { return false; }
}

/** One line per key, in stored order, without the stamp key itself; a stamped key is marked locked. */
export function metadataLines(metadata: JsonObject): MetadataLine[] {
  return Object.entries(metadata).filter(([key]) => key !== STAMP_KEY).map(([key, value]) => ({
    key, text: typeof value === "string" ? (readsAsJson(value) ? JSON.stringify(value) : value) : JSON.stringify(value), locked: isLocked(metadata, key)
  }));
}

/** The edited text as the thread's new metadata, or one line saying why it cannot be saved. */
export function parseMetadataEdit(text: string, stored: JsonObject): MetadataEdit {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { ok: false, message: "Metadata must be a JSON object, like {\"team\": \"a\"}." }; }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, message: "Metadata must be a JSON object, like {\"team\": \"a\"}." };
  const metadata = value as JsonObject;
  const locked = Object.keys(metadata).find((key) => isLocked(stored, key));
  return locked === undefined ? { ok: true, metadata } : { ok: false, message: `${locked} is set by the server and cannot be changed.` };
}

/** The server's `metadata` query for a key = value pair: a value that is JSON (3, true, null) matches as that, other text as text. */
export function metadataQuery(key: string, value: string): string | undefined {
  const name = key.trim();
  if (name === "") return undefined;
  let matched: JsonValue = value;
  try { matched = JSON.parse(value) as JsonValue; } catch { /* matches as text */ }
  return JSON.stringify({ [name]: matched });
}
