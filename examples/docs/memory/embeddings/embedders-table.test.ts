// memory/embeddings, "Choose an embedder": every built-in embedder builds with no request, and the
// id and vector length the table shows are the ones a store would key its vectors by.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./embedders-table.ts";

test("each embedder's id names its model and its length", () => {
  const rows = main();
  assert.equal(rows.length, 12);
  for (const row of rows) {
    assert.ok(row.dimensions > 0, row.name);
    const id = String(row.id);
    if (!id.startsWith("vertex-embedder:")) assert.ok(id.endsWith(`@${row.dimensions}`), id);
  }
  assert.deepEqual(rows.map((row) => row.dimensions), [384, 768, 1536, 3072, 768, 1536, 1536, 1024, 1024, 768, 768, 768]);
});
