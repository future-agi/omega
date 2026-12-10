// With no embedder only the lexical match comes back. With one, the paraphrase is re-admitted by
// cosine alone and credited importance 0.8 x 1 + recency 1 x 0.5 + usage decay 0.1 = 1.4, exactly once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./embedding-leg.ts";

test("an embedder re-admits the paraphrase and credits its intrinsic terms", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  assert.equal(ranked["embedder: null"]!.length, 1);
  const withEmbedder = ranked["embedder: topics-v1"]!;
  assert.equal(withEmbedder.length, 2);
  assert.match(withEmbedder[1]!, /readmitted=1\.4  Money back requests/);
  assert.match(withEmbedder[0]!, /readmitted=-  Refund approval/);
});
