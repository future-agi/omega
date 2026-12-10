// A MemoryFileLockError means the write did not land. Retry it; never swallow it, or a reported
// failure turns back into silent loss.
import { MemoryFileLockError, type FileMemoryStore } from "@omega/memory";

type MemoryInput = Parameters<FileMemoryStore["put"]>[0];

export async function putWithRetry(store: FileMemoryStore, record: MemoryInput, attempts = 3) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await store.put(record);
    } catch (error) {
      if (!(error instanceof MemoryFileLockError) || attempt === attempts) throw error; // (1)
    }
  }
}

export async function main(store: FileMemoryStore) {
  const record: MemoryInput = {
    content: "Deploys run on Fridays",
    scope: "workspace",
    workspaceId: "acme",
    tags: [],
    importance: 0.6
  };
  return putWithRetry(store, record);
}
