// A run store test double whose every call settles on a later tick (after a setImmediate), as a run store over a
// network database would, instead of at once as the SQLite store does. `before` runs during that wait, before the
// wrapped call, so a test can make something happen exactly while a caller awaits the store.
import type { StudioRunEventStore, StudioRunIndexStore, StudioRunStore } from "../src/runs/run-store.js";

export type DelayedRunStoreHook = (method: string, args: readonly unknown[]) => void | Promise<void>;

const later = () => new Promise<void>((resolve) => { setImmediate(resolve); });

function delayed<T extends object>(target: T, before: DelayedRunStoreHook | undefined, passThrough: ReadonlySet<string>): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver) as unknown;
      if (typeof property !== "string" || passThrough.has(property) || typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        await later();
        await before?.(property, args);
        return (value as (...callArgs: unknown[]) => unknown).apply(object, args);
      };
    }
  });
}

/** The index of `index`, each call settling on a later tick. `revisionOwnership` (synchronous by design) passes through. */
export function delayedRunIndex(index: StudioRunIndexStore, before?: DelayedRunStoreHook): StudioRunIndexStore {
  return delayed(index, before, new Set(["revisionOwnership"]));
}

/** The event log of `events`, each call settling on a later tick. */
export function delayedRunEvents(events: StudioRunEventStore, before?: DelayedRunStoreHook): StudioRunEventStore {
  return delayed(events, before, new Set());
}

/** Both halves of `store`, delayed. */
export function delayedRunStore(store: StudioRunStore, before?: DelayedRunStoreHook): StudioRunStore {
  return { index: delayedRunIndex(store.index, before), events: delayedRunEvents(store.events, before) };
}
