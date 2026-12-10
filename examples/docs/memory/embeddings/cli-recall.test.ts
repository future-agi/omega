// The CLI's semantic recall on a stand-in for Ollama: storing sends nothing, the search embeds the
// record and the question on the local server with no key, finds the record by meaning, and says
// once on stderr where the text went. Without OMEGA_SEMANTIC_RECALL=1 the same search is lexical.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cli-recall.ts";

test("OMEGA_SEMANTIC_RECALL=1 with OMEGA_EMBEDDER=ollama recalls by meaning through the CLI", async () => {
  const { runs, requests } = await main();
  assert.deepEqual(runs.map((run) => run.status), [0, 0, 0]);
  const [put, search, lexical] = runs;
  assert.equal(put?.stderr, "", "storing a record sends nothing and says nothing");
  assert.match(search?.stdout ?? "", /Production deploys need two approvals/, "found with no shared word");
  assert.match(
    search?.stderr ?? "",
    /^omega: memory recall is embedding text with Ollama nomic-embed-text at http:\/\/127\.0\.0\.1:\d+\/v1; memory text goes to that server\. To keep recall lexical, unset OMEGA_SEMANTIC_RECALL or set OMEGA_OFFLINE=1\.\n$/
  );
  assert.ok(requests.length > 0);
  assert.ok(requests.every((request) => request.path === "/v1/embeddings" && request.authorization === undefined));
  assert.ok(requests.every((request) => request.body.model === "nomic-embed-text"));
  assert.doesNotMatch(lexical?.stdout ?? "", /Production deploys need two approvals/, "lexical recall misses the paraphrase");
  assert.equal(lexical?.stderr, "", "no opt-in, no embedder, no notice");
});
