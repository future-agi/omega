import {
  FileOmegaDelegatedWorkArtifactStore,
  SqliteOmegaDelegatedWorkArtifactStore,
  type OmegaDelegatedWorkArtifactStore
} from "@omega/core";

export async function delegatedWorkArtifactStoreFromPath(
  storePath: string
): Promise<OmegaDelegatedWorkArtifactStore> {
  return isSqliteStorePath(storePath)
    ? SqliteOmegaDelegatedWorkArtifactStore.open(storePath)
    : new FileOmegaDelegatedWorkArtifactStore(storePath);
}

export async function withDelegatedWorkArtifactStore<T>(
  storePath: string,
  body: (store: OmegaDelegatedWorkArtifactStore) => Promise<T>
): Promise<T> {
  const store = await delegatedWorkArtifactStoreFromPath(storePath);
  try {
    return await body(store);
  } finally {
    if (store instanceof SqliteOmegaDelegatedWorkArtifactStore) {
      store.close();
    }
  }
}

export function isSqliteStorePath(storePath: string): boolean {
  return /\.(?:sqlite|sqlite3|db)$/i.test(storePath);
}
