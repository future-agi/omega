/**
 * Writing several records in one save, for a caller that would otherwise call `put` once per record (the document ingest,
 * `ingest/pipeline.ts`). Internal: not exported from the package.
 *
 * The batch is found through the `put` the caller holds, never through a member of the store. A wrapper that intercepts
 * `put` (a provenance stamp, a poison gate, a known-credential check, a dream's bookkeeping) hands out a `put` of its own,
 * so it is never matched here, and the caller keeps writing through that `put`, one record at a time. A member on the
 * store would not be safe: those wrappers pass every other member, symbol keys included, through to the store inside.
 */
import { CallsForRecords } from "../internal/calls-for-records.js";
import type { MemoryRecord } from "../types.js";

/** Writes `records` in one save and resolves to what `put` returns for each, in the same order. One refusal writes none of them. `undefined`: it wrote nothing, because the records have to be put one by one. */
export type MemoryPutMany = (
  records: readonly Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">[],
) => Promise<MemoryRecord[] | undefined>;

const batchedPuts = new WeakMap<object, (store: object) => MemoryPutMany | undefined>();

/** Note that `put`, a store class's own method, has a one-save form: `batch(store)` gives it for one store, or nothing when that store cannot write a batch. */
export function registerMemoryPutMany(
  put: object,
  batch: (store: object) => MemoryPutMany | undefined,
): void {
  batchedPuts.set(put, batch);
}

/**
 * The `put` of `store` for `count` records, asked for once for each record, as putting them one by one does. `putMany` is its one-save form, or `undefined`
 * unless every answer is the very method a store class registered; `calls` are then the answers, to put the records one by one.
 */
export function memoryPutsFor(
  store: object,
  count: number,
): { readonly calls: CallsForRecords; readonly putMany: MemoryPutMany | undefined } {
  const calls = new CallsForRecords(store, "put", count, batchedPuts);
  const batch = calls.known ? batchedPuts.get(calls.first as object) : undefined;
  return { calls, putMany: batch?.(store) };
}
