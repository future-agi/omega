// A full three-part name opens; a short name is refused before any request; a DELTA_SYNC index is
// refused when `open` reads its type.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DATABRICKS_URL, databricksWorkspace } from "../../databricks-indexes.ts";
import { withServed } from "../../wire.ts";
import { main } from "./indexes.ts";

test("recordsIndex and vectorsIndex", async () => {
  const workspace = databricksWorkspace({
    "main.omega.synced_vectors": { embeddingColumn: "embedding", embeddingDimension: 4, indexType: "DELTA_SYNC" }
  });
  const { result } = await withServed(DATABRICKS_URL, (method, path, body) => workspace.request(method, path, body), () =>
    main({ workspaceUrl: DATABRICKS_URL, token: "docs-example-token" })
  );
  assert.equal(result.ok, "opened");
  assert.equal(
    result.shortName,
    'databricks: recordsIndex must be a full three-part index name (catalog.schema.index), received "memory_records"'
  );
  assert.match(result.deltaSync, /index main\.omega\.synced_vectors is DELTA_SYNC; this driver writes rows directly and needs a DIRECT_ACCESS index/);
});
