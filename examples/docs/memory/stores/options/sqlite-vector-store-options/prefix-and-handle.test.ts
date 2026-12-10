// Two prefixes in one file are two separate stores; the lexical leg runs (a BM25 signal on the hit);
// a prefix that is not an SQL identifier is refused; close() leaves an injected handle open.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./prefix-and-handle.ts";

test("tablePrefix, timeoutMs and database do what the page says", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-sqlite-vector-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = await main(join(dir, "vectors.db"));

  assert.deepEqual(result.inAcme.map((hit) => hit.record.content), ["Acme ships on Fridays."]);
  assert.equal(typeof result.inAcme[0]!.signals?.bm25Score, "number");
  assert.deepEqual(result.inGlobex, []);
  assert.equal(result.refused, 'sqlite table prefix "acme-memory" must match [A-Za-z_][A-Za-z0-9_]* — it is an identifier, not a parameter');
  assert.equal(result.rowsAfterClose, 1, "the store did not close the handle it was given");
});
