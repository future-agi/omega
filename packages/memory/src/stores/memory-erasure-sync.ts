/**
 * Package-internal coordination primitives for `FileMemoryStore` concurrent erasure verification.
 * Kept out of public package entrypoints so internal synchronization does not widen the public API surface.
 */

export interface ReadLogSyncBridge {
  whenSettled<T>(fn: () => T): Promise<T>;
  setErasedCheck(check: (id: string) => boolean): void;
}

type FileTurnRunner = <T>(filePath: string, fn: () => Promise<T>) => Promise<T>;

let fileTurnRunner: FileTurnRunner | undefined;
const readLogBridges = new WeakMap<object, ReadLogSyncBridge>();

export function registerInProcessFileTurn(runner: FileTurnRunner): void {
  fileTurnRunner = runner;
}

export function runInProcessFileTurn<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  return fileTurnRunner !== undefined ? fileTurnRunner(filePath, fn) : fn();
}

export function registerReadLogSyncBridge(sidecar: object, bridge: ReadLogSyncBridge): void {
  readLogBridges.set(sidecar, bridge);
}

export function readLogSyncBridgeOf(sidecar: object | undefined): ReadLogSyncBridge | undefined {
  return sidecar !== undefined ? readLogBridges.get(sidecar) : undefined;
}
