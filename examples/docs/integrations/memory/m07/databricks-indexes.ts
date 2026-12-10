// Test plumbing for the Databricks examples: an in-process Vector Search workspace, built from the
// emulator source kept beside the driver (never built), holding the two direct-access indexes the store expects.
// Pages never show this file.
import {
  createFakeDatabricksTransport,
  type FakeDatabricksTransport
} from "../../../../../packages/memory/src/backends/memory-databricks-vector-search-fake.ts";

export const DATABRICKS_URL = "https://dbc-abcd1234-5678.cloud.databricks.com";
export const RECORDS_INDEX = "main.omega.memory_records";
export const VECTORS_INDEX = "main.omega.memory_vectors";

/** A workspace with the records index (a 2-wide placeholder column) and a 4-wide vectors index. */
export function databricksWorkspace(
  extra: Record<string, { embeddingColumn: string; embeddingDimension: number; indexType?: "DIRECT_ACCESS" | "DELTA_SYNC" }> = {}
): FakeDatabricksTransport {
  return createFakeDatabricksTransport({
    indexes: {
      [RECORDS_INDEX]: { embeddingColumn: "embedding", embeddingDimension: 2 },
      [VECTORS_INDEX]: { embeddingColumn: "embedding", embeddingDimension: 4 },
      ...extra
    }
  });
}
