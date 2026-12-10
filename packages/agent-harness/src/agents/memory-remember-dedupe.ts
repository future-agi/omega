import type { FileMemoryStore, MemoryRecord } from "@omega/core";

function marked(record: MemoryRecord): boolean {
  const value = record.metadata?.omegaAgents;
  return Object.hasOwn(record.metadata ?? {}, "omegaAgents") && value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.hasOwn(value, "auto") && value.auto === true;
}
const keys = (record: MemoryRecord) => Object.keys(record.metadata ?? {}).sort().join("\u0000");
const identities = ["agentId", "workspaceId", "sessionId", "ownerId", "orgId"] as const;
function eligible(record: MemoryRecord, saved: MemoryRecord): boolean {
  return marked(record) && record.scope === "workspace" && record.content === saved.content
    && record.kind === saved.kind && record.importance === saved.importance
    && identities.every((key) => Object.hasOwn(record, key) === Object.hasOwn(saved, key) && record[key] === saved[key])
    && (record.tags ?? []).length === (saved.tags ?? []).length
    && (record.tags ?? []).every((tag, i) => tag === saved.tags?.[i]) && keys(record) === keys(saved)
    && Number.isFinite(Date.parse(record.createdAt));
}
const compare = (a: MemoryRecord, b: MemoryRecord) => Date.parse(a.createdAt) - Date.parse(b.createdAt)
  || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * After put AND durable read-back, under the harness's scope lock. Only marked, same-shaped stored notes
 * participate (LR-01 R2): a curated kind, extra metadata key, different tags or tenant remains untouched.
 * Elect the maximum (createdAt, id), including this write. Under clock rollback that is NOT necessarily
 * the last published copy. Never delete the maximum; the caller still returns its own saved id/masking,
 * even when that id lost the election. This is active-record retirement, not operation-log erasure.
 * The FileMemoryStore API cannot atomically test marker/kind at deletion: concurrent administrative
 * rewrites outside the harness scope lock remain a store-atomicity boundary, as in LR-01 R2.
 */
export async function retireAutomaticNotes(store: Pick<FileMemoryStore, "list" | "delete">, saved: MemoryRecord, signal?: AbortSignal): Promise<number> {
  let retired = 0;
  try {
    const workspaceId = Object.hasOwn(saved, "workspaceId") ? saved.workspaceId : undefined;
    if (typeof workspaceId !== "string" || !marked(saved) || saved.scope !== "workspace" || !eligible(saved, saved) || signal?.aborted
      || Object.keys(saved.metadata ?? {}).some((key) => key !== "omegaAgents" && key !== "memoryGuard" && key !== "origin")) return 0;
    const candidates = (await store.list("workspace")).filter((record) => eligible(record, saved));
    if (candidates.length === 0) return 0;
    const maximum = candidates.reduce((best, record) => compare(record, best) > 0 ? record : best);
    for (const record of candidates) {
      if (signal?.aborted) break;
      if (compare(record, maximum) >= 0) continue;
      try {
        if (await store.delete(record.id, { identity: { workspaceId }, ...(signal ? { signal } : {}) })) retired++;
      } catch { /* One failed retirement must not prevent the next or obscure the confirmed write. */ }
    }
  } catch { /* Cleanup never changes a successful write into an unknown outcome; no paths are emitted. */ }
  return retired;
}
