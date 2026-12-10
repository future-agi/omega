// The edit a state fork was made with, kept for this tab: the fields it changed, before and after, by the fork's run
// id. The editor writes it on save and the fork's lineage note reads it, so the person who opens the fork sees the
// edit. Kept in memory and in sessionStorage (a reload in the same tab keeps it); a browser that refuses storage
// keeps it in memory only.

export interface StateEditRecord {
  readonly before: unknown;
  readonly after: unknown;
}

const KEY = "omega.studio.state-edits";
const LIMIT = 20;
const memory = new Map<string, StateEditRecord>();

function storage(): Storage | undefined {
  try { return globalThis.sessionStorage ?? undefined; } catch { return undefined; }
}

function stored(): Array<[string, StateEditRecord]> {
  try {
    const parsed: unknown = JSON.parse(storage()?.getItem(KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((item): item is [string, StateEditRecord] =>
      Array.isArray(item) && item.length === 2 && typeof item[0] === "string" && item[1] !== null && typeof item[1] === "object") : [];
  } catch { return []; }
}

export function rememberStateEdit(runId: string, record: StateEditRecord): void {
  memory.delete(runId);
  memory.set(runId, record);
  while (memory.size > LIMIT) memory.delete(memory.keys().next().value!);
  try {
    const kept = [...stored().filter(([id]) => id !== runId), [runId, record] as [string, StateEditRecord]].slice(-LIMIT);
    storage()?.setItem(KEY, JSON.stringify(kept));
  } catch { /* kept in memory only */ }
}

export function stateEditOf(runId: string): StateEditRecord | undefined {
  return memory.get(runId) ?? stored().find(([id]) => id === runId)?.[1];
}

/** Clears the records (tests). */
export function forgetStateEdits(): void {
  memory.clear();
  try { storage()?.removeItem(KEY); } catch { /* nothing kept */ }
}
