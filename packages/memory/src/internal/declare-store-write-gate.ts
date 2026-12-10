import { resolveMemoryStoreWriteGate, type MemoryStoreWriteGateOption } from "../stores/memory-store-write-gate.js";
import { memoryStoreWriteGateKey } from "./store-write-gate-key.js";

/**
 * Mark a store with the write gate it was built with, as a non-enumerable own data property that
 * `memoryStoreWriteGate()` reads. `false` records that screening is off. Called from a store's constructor.
 */
export function declareMemoryStoreWriteGate(store: object, option: MemoryStoreWriteGateOption | undefined): void {
  // A null-prototype descriptor: a polluted `Object.prototype.get` or `set` must not turn this data property into an accessor.
  const descriptor = Object.create(null) as PropertyDescriptor;
  descriptor.value = resolveMemoryStoreWriteGate(option) ?? false;
  Object.defineProperty(store, memoryStoreWriteGateKey, descriptor);
}
