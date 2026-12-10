import {
  FileAgentReleaseOnlineEvalWorkerRunStore,
  FileAppProofBundleDriftWorkerRunStore,
  FileModelRoutePolicyDriftWorkerRunStore,
  SqliteAgentReleaseOnlineEvalWorkerRunStore,
  SqliteAppProofBundleDriftWorkerRunStore,
  SqliteModelRoutePolicyDriftWorkerRunStore,
  type AgentReleaseOnlineEvalWorkerRunStore,
  type AppProofBundleDriftWorkerRunStore,
  type ModelRoutePolicyDriftWorkerRunStore
} from "@omega/core";
import { isSqliteStorePath } from "./delegated-work-artifact-store.js";

export async function agentReleaseOnlineEvalWorkerRunStoreFromPath(
  storePath: string
): Promise<AgentReleaseOnlineEvalWorkerRunStore> {
  return isSqliteStorePath(storePath)
    ? SqliteAgentReleaseOnlineEvalWorkerRunStore.open(storePath)
    : new FileAgentReleaseOnlineEvalWorkerRunStore(storePath);
}

export async function appProofBundleDriftWorkerRunStoreFromPath(
  storePath: string
): Promise<AppProofBundleDriftWorkerRunStore> {
  return isSqliteStorePath(storePath)
    ? SqliteAppProofBundleDriftWorkerRunStore.open(storePath)
    : new FileAppProofBundleDriftWorkerRunStore(storePath);
}

export async function modelRoutePolicyDriftWorkerRunStoreFromPath(
  storePath: string
): Promise<ModelRoutePolicyDriftWorkerRunStore> {
  return isSqliteStorePath(storePath)
    ? SqliteModelRoutePolicyDriftWorkerRunStore.open(storePath)
    : new FileModelRoutePolicyDriftWorkerRunStore(storePath);
}

export async function withAgentReleaseOnlineEvalWorkerRunStore<T>(
  storePath: string,
  body: (store: AgentReleaseOnlineEvalWorkerRunStore) => Promise<T>
): Promise<T> {
  const store = await agentReleaseOnlineEvalWorkerRunStoreFromPath(storePath);
  try {
    return await body(store);
  } finally {
    closeWorkerRunStore(store);
  }
}

export async function withModelRoutePolicyDriftWorkerRunStore<T>(
  storePath: string,
  body: (store: ModelRoutePolicyDriftWorkerRunStore) => Promise<T>
): Promise<T> {
  const store = await modelRoutePolicyDriftWorkerRunStoreFromPath(storePath);
  try {
    return await body(store);
  } finally {
    closeWorkerRunStore(store);
  }
}

export function closeWorkerRunStore(
  store:
    | AgentReleaseOnlineEvalWorkerRunStore
    | AppProofBundleDriftWorkerRunStore
    | ModelRoutePolicyDriftWorkerRunStore
): void {
  if (
    store instanceof SqliteAgentReleaseOnlineEvalWorkerRunStore ||
    store instanceof SqliteAppProofBundleDriftWorkerRunStore ||
    store instanceof SqliteModelRoutePolicyDriftWorkerRunStore
  ) {
    store.close();
  }
}
