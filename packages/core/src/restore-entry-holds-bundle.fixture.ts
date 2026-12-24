import { onTestFinished } from "vitest";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  memorySnapshotBundleToJson,
  type MemorySnapshotBundle,
} from "@omega/memory";
import { SqliteMemoryStore } from "./sqlite.js";

/**
 * For the rest of the test that calls it, makes the stores write a `snapshot.restore` entry as 1.9.0 and earlier did, with the whole bundle in it (records,
 * links, blocks and log). Files and bundles of those versions still hold such entries, so an erase must go on handling them.
 */
export function restoreEntriesHoldTheBundle(): void {
  for (const { prototype } of [InMemoryMemoryStore, FileMemoryStore, SqliteMemoryStore]) {
    const store = prototype as unknown as Record<
      "restoreSnapshot" | "recordOperation",
      (...args: unknown[]) => unknown
    >;
    const { restoreSnapshot, recordOperation } = store,
      given = new WeakMap<object, MemorySnapshotBundle>();
    onTestFinished(() => void Object.assign(store, { restoreSnapshot, recordOperation }));
    store.restoreSnapshot = function (bundle, options) {
      given.set(this, bundle as MemorySnapshotBundle);
      return restoreSnapshot.call(this, bundle, options);
    };
    store.recordOperation = function (kind, input) {
      const entry = input as { readonly after?: unknown };
      const whole =
        kind === "snapshot.restore" && entry.after !== undefined ? given.get(this) : undefined;
      return recordOperation.call(
        this,
        kind,
        whole === undefined ? entry : { ...entry, after: memorySnapshotBundleToJson(whole) },
      );
    };
  }
}
