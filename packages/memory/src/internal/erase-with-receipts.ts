import type { MemoryDeletionReceipt, VerifiableDeleteOptions } from "../memory-deletion.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * For `verifiablyDeleteMemories`: the same erase with a receipt for each position. An id given twice is looked for again at its second place, and is gone by
 * then. Where the records go one by one, each receipt is the first one its erase gave, and the store is asked for nothing more. It is held here, by the
 * public function, because everything `memory-deletion.ts` exports is public.
 */
export const eraseWithReceipts = new WeakMap<
  object,
  (
    store: MemoryStore,
    recordIds: readonly string[],
    options?: VerifiableDeleteOptions,
  ) => Promise<MemoryDeletionReceipt[]>
>();
