// Each filter field narrows listBlocks the way the page says, and the three connector stores
// (in memory, JSON file, core SQLite) agree on every result.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SqliteMemoryStore } from "@omega/core";
import { FileMemoryStore } from "@omega/memory";
import { main } from "./filters.ts";

const EXPECTED = {
  all: ["ada", "bob", "glossary", "invoices", "persona"],
  ids: ["persona"],
  noIds: [],
  tripHelper: ["ada", "bob", "glossary", "persona"],
  ada: ["ada", "glossary", "invoices", "persona"],
  acme: ["ada", "bob", "glossary", "persona"],
  travel: ["ada", "glossary", "persona"],
  user: ["ada", "bob"],
  tagged: ["glossary", "persona"],
  noTags: ["ada", "bob", "glossary", "invoices", "persona"]
};

test("each field narrows the list as documented", async () => {
  assert.deepEqual(await main(), EXPECTED);
});

test("FileMemoryStore and the core SqliteMemoryStore apply the same filter", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-block-filter-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(await main(new FileMemoryStore(join(dir, "memory.json"))), EXPECTED);
  const sqlite = await SqliteMemoryStore.open(":memory:");
  try {
    assert.deepEqual(await main(sqlite), EXPECTED);
  } finally {
    sqlite.close();
  }
});
