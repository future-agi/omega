// Shared with core's SQLite store, which sets it with Symbol.for. Read through memoryStoreWriteGate().
export const memoryStoreWriteGateKey = Symbol.for("omega.memory.store-write-gate");
