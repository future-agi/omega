import { AsyncLocalStorage } from "node:async_hooks";
import { ownField } from "./own-fields.js";

type ResponsesTruncation = "auto" | "disabled" | undefined;

// Internal provenance: shared projections keep the descriptor untouched and never run its getter.
const truncationAccessors = new WeakMap<object, { getter: () => unknown; receiver: object }>();

// Validated accessor reads owned by one open retry-wrapper invocation, by original receiver, then getter. Every
// invocation owns its store (nested retry layers and deadline clones read again), and the store closes when that
// invocation settles, so work it spawned that runs later reads afresh.
interface DispatchStore {
  open: boolean;
  readonly reads: WeakMap<object, Map<() => unknown, ResponsesTruncation>>;
}
const dispatchStores = new AsyncLocalStorage<DispatchStore>();

export function copyTruncationDescriptor(source: object, target: object, descriptor: PropertyDescriptor): void {
  Object.defineProperty(target, "truncation", descriptor);
  if (Object.hasOwn(descriptor, "get") && descriptor.get !== undefined) {
    const inherited = truncationAccessors.get(source);
    truncationAccessors.set(target, {
      getter: descriptor.get,
      receiver: inherited?.getter === descriptor.get ? inherited.receiver : source
    });
  }
}

/**
 * @internal One retry-wrapper invocation: its attempts reuse the first validated accessor read on the original
 * receiver. Work runs inside the scope only through `run` and `iterate` (construction, pulls and cleanup); `close`
 * ends it. Contract: a non-enumerable truncation accessor is read once per retry-wrapper invocation; nested retry
 * layers and deadline clones may read it again, so a getter that changes its answer between reads is unsupported.
 */
export function createTruncationDispatchScope(): {
  run<T>(work: () => T): T;
  iterate<T>(open: () => AsyncIterable<T>): AsyncIterable<T>;
  close(): void;
} {
  const store: DispatchStore = { open: true, reads: new WeakMap() };
  const run = <T>(work: () => T): T => dispatchStores.run(store, work);
  return {
    run,
    async *iterate<T>(open: () => AsyncIterable<T>): AsyncIterable<T> {
      const iterator = run(() => open()[Symbol.asyncIterator]());
      let done = false;
      try {
        while (true) {
          const next = await run(() => iterator.next());
          if (next.done === true) { done = true; return; }
          yield next.value;
        }
      } finally {
        if (!done && iterator.return !== undefined) await run(() => iterator.return!());
      }
    },
    close(): void {
      store.open = false;
    }
  };
}

function validResponsesTruncation(value: unknown): ResponsesTruncation {
  if (value !== undefined && value !== "auto" && value !== "disabled") {
    throw new TypeError('Responses truncation must be "auto" or "disabled".');
  }
  return value;
}

/** Read an accessor once per active dispatch on its original receiver; outside a dispatch, read afresh. */
function readAccessor(getter: () => unknown, receiver: object): ResponsesTruncation {
  const store = dispatchStores.getStore();
  const reads = store?.open === true ? store.reads : undefined;
  const known = reads?.get(receiver);
  if (known?.has(getter) === true) return known.get(getter);
  const value = validResponsesTruncation(Reflect.apply(getter, receiver, []) as unknown);
  if (reads !== undefined) {
    if (known === undefined) reads.set(receiver, new Map([[getter, value]]));
    else known.set(getter, value);
  }
  return value;
}

/** Only Responses reads this field; invoke a projected accessor with its original request receiver. */
export function readResponsesTruncation(source: object): ResponsesTruncation {
  const accessor = truncationAccessors.get(source);
  const descriptor = Object.getOwnPropertyDescriptor(source, "truncation");
  if (accessor !== undefined && descriptor !== undefined && Object.hasOwn(descriptor, "get") && descriptor.get === accessor.getter) {
    return readAccessor(accessor.getter, accessor.receiver);
  }
  // Own accessor only: a descriptor object's inherited `get` must never override an own data value.
  if (descriptor !== undefined && Object.hasOwn(descriptor, "get") && typeof descriptor.get === "function") {
    return readAccessor(descriptor.get, source);
  }
  return validResponsesTruncation(Object.hasOwn(source, "truncation") ? ownField(source, "truncation") : undefined);
}
