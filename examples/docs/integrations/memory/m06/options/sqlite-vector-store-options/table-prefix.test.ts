// Each prefix gets its own two tables in the shared file, each store lists only its own records, and
// a prefix that is not a SQL identifier is refused before any table is created.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { main } from "./table-prefix.ts";

test("tablePrefix separates tenants inside one file", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-sqlite-prefix-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, "log", () => {});
  const file = join(dir, "omega-memory.db");
  const { seen, refused } = await main(file);

  assert.deepEqual(seen, {
    acme: ["Acme's fiscal year starts in April."],
    globex: ["Globex's fiscal year starts in July."]
  });
  assert.match(refused, /must match \[A-Za-z_\]\[A-Za-z0-9_\]\*/);
  const tables = new DatabaseSync(file).prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
  assert.deepEqual(tables.map((row) => row.name), [
    "acme_memory_records",
    "acme_memory_vectors",
    "globex_memory_records",
    "globex_memory_vectors"
  ]);
});
