// Each prefix gets its own two indexes, lower-cased; each store lists only its own records; and a
// prefix the service would reject is refused before any request is sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withGlobalFetch } from "../../stand-ins-graph.ts";
import { azureSearchStandIn } from "../../stand-ins-saas.ts";
import { main } from "./index-prefix.ts";

test("indexPrefix gives each tenant its own indexes", async () => {
  const azure = azureSearchStandIn();
  const { seen, refused } = await withGlobalFetch(azure.fetch, () => main("test-admin-key"));

  assert.deepEqual(seen, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  assert.deepEqual(azure.service.indexNames().sort(), [
    "acme-memory-records",
    "acme-memory-vectors",
    "globex-memory-records",
    "globex-memory-vectors"
  ]);
  assert.match(refused, /no consecutive or trailing separators/);
  assert.ok(azure.seen.every((request) => !request.url.includes("acme--memory")), "the bad prefix sent nothing");
});
