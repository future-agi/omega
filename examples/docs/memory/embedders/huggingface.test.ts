// The Hugging Face embedder page's example against the stand-in `fetch` in stand-in.ts: the URL, the prompt name
// each side of retrieval sends and the batching, with no server, key or network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as huggingface } from "./huggingface.ts";

const EXPECTED_ORDER = ["Quarterly revenue was 2.3M USD, up 15%.", "Customer churn dropped to 4.2% in Q3."];

test("TEI: /embed, no auth, prompt_name on the query side only, three documents in one request", async (t) => {
  t.mock.method(console, "log", () => {});
  const { embedderId, results, calls } = await huggingface();
  assert.equal(embedderId, "tei-embedder:BAAI/bge-small-en-v1.5@384");
  assert.deepEqual(results.map((r) => r.record.content), EXPECTED_ORDER);
  assert.equal(calls[0]?.url, "http://127.0.0.1:8080/embed");
  assert.equal(calls[0]?.authorization, undefined);
  assert.equal(calls[0]?.body.prompt_name, "query");
  assert.equal(calls[1]?.body.prompt_name, undefined);
  assert.equal(calls[1]?.body.truncation_direction, "Right");
  assert.equal((calls[1]?.body.inputs as string[]).length, 3);
});
