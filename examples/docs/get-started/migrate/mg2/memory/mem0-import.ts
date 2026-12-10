// Move memory from Mem0: read the JSON that Mem0's `get_all` returned and put each memory into an Omega
// store. Mem0's user_id, agent_id and run_id become a scope and the tenant id that scope needs.
import { readFile } from "node:fs/promises";
import { FileMemoryStore, type MemoryRecord, type MemoryStore } from "@omega/memory";

/** One memory as Mem0's `get_all` returns it. */
export interface Mem0Memory {
  readonly id: string;
  readonly memory: string;
  readonly user_id?: string;
  readonly agent_id?: string;
  readonly run_id?: string;
  readonly metadata?: Record<string, string | number | boolean> | null;
  readonly categories?: readonly string[];
  readonly created_at?: string;
}

type NewRecord = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;

export function fromMem0(m: Mem0Memory): NewRecord {
  const identity = m.run_id !== undefined // (1)
    ? { scope: "session" as const, sessionId: m.run_id }
    : m.user_id !== undefined
      ? { scope: "user" as const, ownerId: m.user_id }
      : m.agent_id !== undefined
        ? { scope: "agent" as const, agentId: m.agent_id }
        : { scope: "global" as const };
  return {
    ...identity,
    ...(m.user_id !== undefined ? { ownerId: m.user_id } : {}),
    ...(m.agent_id !== undefined ? { agentId: m.agent_id } : {}),
    content: m.memory,
    tags: [...(m.categories ?? [])], // (2)
    importance: 0.5, // (3)
    metadata: {
      ...(m.metadata ?? {}),
      importedFrom: "mem0",
      originalId: m.id, // (4)
      originalCreatedAt: m.created_at ?? null
    }
  };
}

export async function importMem0(exportFile: string, store: MemoryStore) {
  const parsed = JSON.parse(await readFile(exportFile, "utf8")) as
    | { results: Mem0Memory[] }
    | Mem0Memory[];
  const memories = Array.isArray(parsed) ? parsed : parsed.results; // (5)
  const stored = [];
  for (const m of memories) stored.push(await store.put(fromMem0(m)));
  return stored;
}

export async function main(exportFile = "mem0-export.json", storeFile = ".omega/memory.json") {
  const store = new FileMemoryStore(storeFile);
  const stored = await importMem0(exportFile, store);
  for (const record of stored) {
    console.log(`${record.scope} ${record.ownerId ?? record.agentId ?? "-"}: ${record.content}`);
  }
  return { store, stored };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], process.argv[3]);
