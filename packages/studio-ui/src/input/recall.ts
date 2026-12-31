// Earlier inputs, per project and entry, for this viewer only (LG-030): one concern. ↑ and ↓ in the input's first field
// walk back and forth through them; recalling one never sends a request. They live in this browser's
// localStorage (a convenience: the page works the same when storage is off, blocked or full, with a list
// kept for this page visit instead), newest first, at most 20 per entry, never the page's key.
// Projects that run one after the other on the same port share the browser's storage, and their agents often share a name: a list
// carries the project it belongs to, and one kept before lists did is given to nobody.

import type { StudioInfo } from "@omega/studio-protocol/client";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { jsonEqual, type Json } from "../state/json-patch.js";

export const RECALL_LIMIT = 20;
/** Inputs larger than this are not kept (recall is for typing less, not for storage). */
export const RECALL_MAX_BYTES = 64 * 1024;
const PREFIX = "omega-studio-inputs:";

const visit = new Map<string, Json[]>();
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

/** The name of an entry's list: its project (by its name and where its runs are kept) and its id. */
export function recallList(info: Pick<StudioInfo, "project" | "store"> | undefined, entryId: string): string {
  return `@${encodeURIComponent(JSON.stringify([info?.project?.name ?? null, info?.store?.location ?? null]))}:${entryId}`;
}

/** The list of `entryId` in the project this page shows. */
export function useRecallList(entryId: string): string {
  return recallList(useOptionalConnection()?.connection.info, entryId);
}

/** The earlier inputs of a list, newest first. */
export function recalledInputs(list: string, storage: Storage | undefined = viewerStorage()): readonly Json[] {
  const kept = visit.get(list);
  if (storage === undefined) return kept ?? [];
  try {
    const raw = storage.getItem(PREFIX + list);
    const parsed = raw === null ? [] : JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed as Json[] : kept ?? [];
  } catch {
    return kept ?? [];
  }
}

/** Keeps `value` as the newest input of a list (once, when it equals the newest already kept). */
export function rememberInput(list: string, value: Json, storage: Storage | undefined = viewerStorage()): void {
  const text = JSON.stringify(value);
  if (new TextEncoder().encode(text).byteLength > RECALL_MAX_BYTES) return;
  const earlier = recalledInputs(list, storage);
  const next = earlier.length > 0 && jsonEqual(earlier[0]!, value) ? [...earlier] : [value, ...earlier].slice(0, RECALL_LIMIT);
  visit.set(list, next);
  if (storage !== undefined) {
    try { storage.setItem(PREFIX + list, JSON.stringify(next)); } catch { /* storage full or blocked: this visit's list still works */ }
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
