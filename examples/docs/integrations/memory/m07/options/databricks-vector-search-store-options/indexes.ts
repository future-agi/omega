// `recordsIndex` and `vectorsIndex` name two direct-access indexes that already exist. `open`
// checks their names and their type before anything is written.
import {
  DatabricksVectorSearchMemoryStore,
  type DatabricksVectorSearchFetchClientOptions
} from "@omega/memory";

export async function main(databricks: DatabricksVectorSearchFetchClientOptions) {
  const open = (recordsIndex: string, vectorsIndex: string) =>
    DatabricksVectorSearchMemoryStore.open({ databricks, recordsIndex, vectorsIndex }).then(
      async (store) => {
        await store.close();
        return "opened";
      },
      (error: Error) => error.message
    );
  return {
    ok: await open("main.omega.memory_records", "main.omega.memory_vectors"), // (1)
    shortName: await open("memory_records", "main.omega.memory_vectors"), // (2)
    deltaSync: await open("main.omega.memory_records", "main.omega.synced_vectors") // (3)
  };
}
