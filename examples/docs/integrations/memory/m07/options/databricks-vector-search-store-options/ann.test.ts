// `exact` pages the whole vectors index with `scan`. `ann` sends one `query` with
// `num_results: annLimit`, so only the nearest record keeps its semantic term.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DATABRICKS_URL, databricksWorkspace } from "../../databricks-indexes.ts";
import { conceptEmbedder, withServed } from "../../wire.ts";
import { main } from "./ann.ts";

test("retrievalMode and annLimit", async () => {
  const workspace = databricksWorkspace();
  const { result, calls } = await withServed(DATABRICKS_URL, (method, path, body) => workspace.request(method, path, body), () =>
    main(conceptEmbedder, { workspaceUrl: DATABRICKS_URL, token: "docs-example-token" })
  );
  assert.deepEqual(result.exact, [
    "121.10 Invoices above 50,000 USD need a second signature.",
    "74.78 Bills are paid on the fifth of each month.",
    "3.50 The espresso machine is descaled every March."
  ]);
  assert.deepEqual(result.ann, [
    "121.10 Invoices above 50,000 USD need a second signature.",
    "5.50 Bills are paid on the fifth of each month.",
    "3.50 The espresso machine is descaled every March."
  ]);
  const queries = calls.filter((call) => call.path.endsWith("/main.omega.memory_vectors/query"));
  assert.equal(queries.length, 1);
  const body = queries[0]!.body as { num_results: number; query_type: string; columns: string[] };
  assert.deepEqual({ n: body.num_results, type: body.query_type }, { n: 1, type: "ANN" });
  assert.deepEqual(body.columns, ["id", "record_id", "embedder_id", "exact"]);
});
