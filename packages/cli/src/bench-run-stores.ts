import {
  FileTerminalBenchRepairRunStore,
  FileTerminalBenchScheduledRunRecordStore,
  SqliteTerminalBenchRepairRunStore,
  SqliteTerminalBenchScheduledRunRecordStore,
  type TerminalBenchRepairRunStore,
  type TerminalBenchScheduledRunRecordStore
} from "@omega/bench";
import { isSqliteStorePath } from "./delegated-work-artifact-store.js";

export async function terminalBenchRepairRunStoreFromPath(
  storePath: string
): Promise<TerminalBenchRepairRunStore> {
  return isSqliteStorePath(storePath)
    ? SqliteTerminalBenchRepairRunStore.open(storePath)
    : new FileTerminalBenchRepairRunStore(storePath);
}

export async function terminalBenchScheduledRunRecordStoreFromPath(
  storePath: string
): Promise<TerminalBenchScheduledRunRecordStore> {
  return isSqliteStorePath(storePath)
    ? SqliteTerminalBenchScheduledRunRecordStore.open(storePath)
    : new FileTerminalBenchScheduledRunRecordStore(storePath);
}

export async function withTerminalBenchRepairRunStore<T>(
  storePath: string,
  body: (store: TerminalBenchRepairRunStore) => Promise<T>
): Promise<T> {
  const store = await terminalBenchRepairRunStoreFromPath(storePath);
  try {
    return await body(store);
  } finally {
    closeTerminalBenchRunStore(store);
  }
}

export async function withTerminalBenchScheduledRunRecordStore<T>(
  storePath: string,
  body: (store: TerminalBenchScheduledRunRecordStore) => Promise<T>
): Promise<T> {
  const store = await terminalBenchScheduledRunRecordStoreFromPath(storePath);
  try {
    return await body(store);
  } finally {
    closeTerminalBenchRunStore(store);
  }
}

export function closeTerminalBenchRunStore(
  store: TerminalBenchRepairRunStore | TerminalBenchScheduledRunRecordStore
): void {
  if (
    store instanceof SqliteTerminalBenchRepairRunStore ||
    store instanceof SqliteTerminalBenchScheduledRunRecordStore
  ) {
    store.close();
  }
}
