// Earlier inputs, per entry, for this viewer only (LG-030): one concern. ↑ and ↓ in the input's first field
// walk back and forth through them; recalling one never sends a request. They live in this browser's
// localStorage (a convenience: the page works the same when storage is off, blocked or full, with a list
// kept for this page visit instead), newest first, at most 20 per entry, never the page's key.

import { perPerson, personKey } from "../connection/account.js";
import { jsonEqual, type Json } from "../state/json-patch.js";

export const RECALL_LIMIT = 20;
/** Inputs larger than this are not kept (recall is for typing less, not for storage). */
export const RECALL_MAX_BYTES = 64 * 1024;
/** Under a server that names the person who signed in, each one has their own in this browser. */
const keyOf = (entryId: string) => `omega-studio-inputs${personKey()}:${entryId}`;

const visit = perPerson(() => new Map<string, Json[]>());
const listeners = new Set<() => void>();
let kept = 0;

/** A number that moves each time an input is kept (so a list read earlier is read again). */
export function keptVersion(): number {
  return kept;
}

/** Calls `listener` each time an input is kept; returns the unsubscribe. */
export function onInputKept(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Earlier inputs of `entryId`, newest first. */
export function recalledInputs(entryId: string, storage: Storage | undefined = viewerStorage()): readonly Json[] {
  const kept = visit().get(entryId);
  if (storage === undefined) return kept ?? [];
  try {
    const raw = storage.getItem(keyOf(entryId));
    const parsed = raw === null ? [] : JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed as Json[] : kept ?? [];
  } catch {
    return kept ?? [];
  }
}

/** Keeps `value` as the newest input of `entryId` (once, when it equals the newest already kept). */
export function rememberInput(entryId: string, value: Json, storage: Storage | undefined = viewerStorage()): void {
  const text = JSON.stringify(value);
  if (new TextEncoder().encode(text).byteLength > RECALL_MAX_BYTES) return;
  const earlier = recalledInputs(entryId, storage);
  const next = earlier.length > 0 && jsonEqual(earlier[0]!, value) ? [...earlier] : [value, ...earlier].slice(0, RECALL_LIMIT);
  visit().set(entryId, next);
  if (storage !== undefined) {
    try { storage.setItem(keyOf(entryId), JSON.stringify(next)); } catch { /* storage full or blocked: this visit's list still works */ }
  }
  kept += 1;
  for (const listener of [...listeners]) listener();
}

function viewerStorage(): Storage | undefined {
  try { return typeof window === "undefined" ? undefined : window.localStorage; } catch { return undefined; }
}

/** The keys that bring back an earlier input, named for the platform: ⌘↑ on a Mac, Ctrl+↑ elsewhere. */
export function recallKeys(platform: string): readonly string[] {
  return /^(Mac|iPhone|iPad|iPod)/i.test(platform) ? ["⌘", "↑"] : ["Ctrl", "↑"];
}
