// The OpenSearch example against a stand-in HTTP server that answers like OpenSearch: the store
// reads `GET /` first and refuses a server that is not OpenSearch, then works exactly like the
// Elasticsearch store's exact path.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OpenSearchMemoryStore } from "@omega/memory";
import { main } from "./opensearch.ts";
import { startSearchStandIn } from "./search-stand-in.ts";
import { main as output } from "./opensearch-output.ts";
import { http, liveSkip, printedBy } from "../m07/live-server.ts";

const PRINTED = [
  "OpenSearch 2.19.0",
  "7.50 Tickets tagged billing go to the finance queue.",
  "3.50 Close duplicate tickets with a link to the original."
];
const LIVE_URL = process.env.OMEGA_TEST_OPENSEARCH_URL;

test("the example checks the server, creates two indices and recalls the routing rule", async (t) => {
  const server = await startSearchStandIn({ distribution: "opensearch", version: "2.19.0" });
  t.after(() => server.close());
  const log = t.mock.method(console, "log", () => {});
  const hits = await main({ opensearch: { url: server.url } });

  assert.equal(log.mock.calls[0]?.arguments[0], "OpenSearch 2.19.0");
  assert.equal(hits[0]?.record.content, "Tickets tagged billing go to the finance queue.");
  assert.deepEqual(server.requests[0], { method: "GET", path: "/", body: "", headers: server.requests[0]!.headers });
  assert.deepEqual([...server.indices.keys()], ["omega_memory_records", "omega_memory_vectors"]);
  const stored = server.indices.get("omega_memory_records")!.docs.get(hits[0]!.record.id)!;
  assert.equal(stored.document, JSON.stringify(hits[0]!.record));
});

test("an Elasticsearch server is refused before any index is created", async (t) => {
  const server = await startSearchStandIn();
  t.after(() => server.close());
  await assert.rejects(
    OpenSearchMemoryStore.open({ opensearch: { url: server.url } }),
    /expected an OpenSearch server .* use ElasticMemoryStore for Elasticsearch/
  );
  assert.equal(server.indices.size, 0);
});

test("the output script prints the server version and the ranked hits", async (t) => {
  const { lines } = await printedBy(t, () => output());
  assert.deepEqual(lines, PRINTED);
});

// Live: start opensearchproject/opensearch:2.19.0 as the OpenSearch page shows, then
//       OMEGA_TEST_OPENSEARCH_URL=http://127.0.0.1:9200 node scripts/docs/run-snippets.mjs --only integrations/memory/m06/opensearch
test(
  "live: against a real OpenSearch server the example prints the lines the page shows",
  { skip: liveSkip("OMEGA_TEST_OPENSEARCH_URL", "opensearchproject/opensearch:2.19.0 on port 9200, security plugin off") },
  async (t) => {
    const url = LIVE_URL!.replace(/\/$/, "");
    const indices = ["omega_memory_records", "omega_memory_vectors"];
    for (const name of indices) {
      const { status } = await http("HEAD", `${url}/${name}`, undefined, [404]);
      assert.equal(status, 404, `${name} already exists on ${url}; use an empty cluster`);
    }
    t.after(async () => {
      for (const name of indices) await http("DELETE", `${url}/${name}`, undefined, [404]);
    });
    const version = ((await http("GET", `${url}/`)).json as { version: { number: string } }).version.number;
    const { lines } = await printedBy(t, () => main({ opensearch: { url } }));
    // The first line names the server's own version; the page shows the one it was captured on.
    assert.deepEqual(lines, [`OpenSearch ${version}`, ...PRINTED.slice(1)]);
    for (const name of indices) assert.equal((await http("HEAD", `${url}/${name}`)).status, 200, `${name} was created`);
  }
);
