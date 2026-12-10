/**
 * Per-instance fail-stop fence for an indeterminate synchronous JSONL append.
 *
 * A thrown append can already have written a fragment OR a complete record. Do
 * not retry on that instance: only a fresh store may replay its authoritative
 * bytes and run its existing recovery policy. In particular, this fence never
 * truncates, rewrites, deletes, or reconciles bytes and is not a writer lock.
 * Callers must own their file exclusively (one open writer instance per file).
 * Reads remain governed by the store, not by this fence.
 */
export interface JsonlAppendLatch {
  /** Check at mutation entry, including before validation and idempotent no-ops. */
  assertWritable(): void;
  /** Fence every failure phase; rethrow the original value without wrapping it. */
  run<T>(append: () => T): T;
}

export function createJsonlAppendLatch(): JsonlAppendLatch {
  let indeterminate = false;
  function assertWritable(): void {
    if (indeterminate) throw new Error("JSONL_STORE_INDETERMINATE");
  }
  return {
    assertWritable,
    run<T>(append: () => T): T {
      assertWritable();
      try {
        return append();
      } catch (error) {
        indeterminate = true;
        throw error;
      }
    }
  };
}
