import { AsyncLocalStorage } from "node:async_hooks";
import type { MemoryRecord } from "../types.js";

/**
 * How a store asks a running dream about a change. A dream reads the memories once, at its start, and people and other programs change them while it
 * runs. So a store asks inside its own write lock, with the record as the lock finds it, and makes the change only when the dream has seen that record.
 */

/** A change of one kind to one record: `purge` removes it, `erase` also lists it as erased, `tombstone` sets it aside in the store. */
export type DreamChangeKind = "add" | "update" | "tombstone" | "purge" | "erase";

export interface DreamWrite {
  /** Note the change of `current` to `next`, before it is published. `false`: it must not be made. A throw stops the write. */
  change(
    kind: DreamChangeKind,
    current: MemoryRecord | undefined,
    next: MemoryRecord | undefined,
    held: Pick<ReadonlyMap<string, MemoryRecord>, "get">,
  ): boolean;
}

const dreams = new AsyncLocalStorage<DreamWrite>();

/** Run `work`, whose writes are the dream's; what others write meanwhile, also in this process, is not. */
export function asDreamWrite<T>(dream: DreamWrite, work: () => Promise<T>): Promise<T> {
  return dreams.run(dream, work);
}

/** The dream the running write belongs to. */
export function dreamOfThisWrite(): DreamWrite | undefined {
  return dreams.getStore();
}

/** Whether the change may be made; always, for a write that is not a dream's. */
export function dreamMayChange(...change: Parameters<DreamWrite["change"]>): boolean {
  return dreams.getStore()?.change(...change) ?? true;
}
