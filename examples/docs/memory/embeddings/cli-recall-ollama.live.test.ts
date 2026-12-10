// memory/embeddings, "Run it on a local model": the built `omega memory` CLI with semantic recall on
// a REAL Ollama (nomic-embed-text), in an empty home directory, the commands the page shows. The
// question shares no word with the record, so finding it proves the vectors carry meaning.
//
//   ollama pull nomic-embed-text && pnpm build
//   OMEGA_LIVE_OLLAMA=1 node --import tsx --import ./examples/docs/_shared/preload.ts \
//     --test examples/docs/memory/embeddings/cli-recall-ollama.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { ollamaSkip, omega } from "../../integrations/models/local/live-ollama.ts";

const skip = await ollamaSkip(["nomic-embed-text"]);
const SEMANTIC = { OMEGA_SEMANTIC_RECALL: "1", OMEGA_EMBEDDER: "ollama" };

test("omega memory search finds a record by meaning with OMEGA_EMBEDDER=ollama", { skip, timeout: 300_000 }, () => {
  const put = omega(["memory", "put", "--content", "Production deploys need two approvals", "--importance", "0.8", "--workspace-id", "acme"], SEMANTIC);
  assert.equal(put.status, 0, put.stderr);
  const id = /^memory (mem_\S+) stored/m.exec(put.stdout)?.[1];
  assert.ok(id, put.stdout);

  const search = omega(["memory", "search", "--query", "who signs off a release?", "--workspace-id", "acme"], SEMANTIC, put.home);
  console.log(`${search.stderr}${search.stdout}`.trimEnd());
  assert.equal(search.status, 0, search.stderr);
  assert.match(search.stderr, /memory recall is embedding text with Ollama nomic-embed-text/);
  assert.match(search.stdout, new RegExp(`^\\d+\\.\\d+ ${id} Production deploys need two approvals$`, "m"));

  const lexical = omega(["memory", "search", "--query", "who signs off a release?", "--workspace-id", "acme"], {}, put.home);
  assert.equal(lexical.status, 0, lexical.stderr);
  assert.doesNotMatch(lexical.stdout, new RegExp(id), "without OMEGA_SEMANTIC_RECALL=1 the same search finds nothing");
});
