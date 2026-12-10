// `databricks` builds the fetch client: every request goes to the workspace URL with the token as a
// bearer token, through `fetch` when one is given. `client` replaces the fetch client entirely;
// a store with neither refuses to open.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DATABRICKS_URL, databricksWorkspace } from "../../databricks-indexes.ts";
import { withServed } from "../../wire.ts";
import { main } from "./transport.ts";

test("databricks options, a custom fetch, and a custom client", async () => {
  const workspace = databricksWorkspace();
  const { result, calls } = await withServed(DATABRICKS_URL, (method, path, body) => workspace.request(method, path, body), () =>
    main(DATABRICKS_URL, "docs-example-token")
  );
  assert.ok(result.fetched >= 3);
  for (const call of calls.slice(0, result.fetched)) {
    assert.ok(call.url.startsWith(`${DATABRICKS_URL}/api/2.0/vector-search/indexes/`));
    assert.equal(call.headers.authorization, "Bearer docs-example-token");
  }
  assert.deepEqual(result.seen, [
    "GET /api/2.0/vector-search/indexes/main.omega.memory_records",
    "GET /api/2.0/vector-search/indexes/main.omega.memory_vectors",
    "POST /api/2.0/vector-search/indexes/main.omega.memory_records/scan"
  ]);
  assert.equal(calls.length, result.fetched + result.seen.length, "the ignored workspace was never contacted");
  assert.match(result.refused, /supply either `client` \(a transport\) or `databricks`/);
});
