import {
  FileDurableRunStore,
  FileWorkflowRunStore,
  SqliteDurableRunStore,
  SqliteWorkflowRunStore,
  expireWorkflowRunWaits,
  type DurableRunStore,
  type WorkflowRunStore
} from "@omega/core";
import { isSqliteStorePath } from "./delegated-work-artifact-store.js";

export async function durableRunStoreFromPath(storePath: string): Promise<DurableRunStore> {
  return isSqliteStorePath(storePath)
    ? SqliteDurableRunStore.open(storePath)
    : new FileDurableRunStore(storePath);
}

export async function workflowRunStoreFromPath(storePath: string): Promise<WorkflowRunStore> {
  const store = isSqliteStorePath(storePath)
    ? await SqliteWorkflowRunStore.open(storePath)
    : new FileWorkflowRunStore(storePath);
  // Every command that touches the run store marks the waits and approvals past their deadline as
  // expired. Nothing is resumed: no tool or model step runs, and a failed check never blocks the command.
  try {
    await expireWorkflowRunWaits(store);
  } catch {
    // The marks are a convenience for list and status; the next command tries again.
  }
  return store;
}

export async function withDurableRunStore<T>(
  storePath: string,
  body: (store: DurableRunStore) => Promise<T>
): Promise<T> {
  const store = await durableRunStoreFromPath(storePath);
  try {
    return await body(store);
  } finally {
    closeDurableRunStore(store);
  }
}

export async function withWorkflowRunStore<T>(
  storePath: string,
  body: (store: WorkflowRunStore) => Promise<T>
): Promise<T> {
  const store = await workflowRunStoreFromPath(storePath);
  try {
    return await body(store);
  } finally {
    closeWorkflowRunStore(store);
  }
}

export function closeDurableRunStore(store: DurableRunStore): void {
  if (store instanceof SqliteDurableRunStore) {
    store.close();
  }
}

export function closeWorkflowRunStore(store: WorkflowRunStore): void {
  if (store instanceof SqliteWorkflowRunStore) {
    store.close();
  }
}
