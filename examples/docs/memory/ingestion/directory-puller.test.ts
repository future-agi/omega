import assert from "node:assert/strict";
import { test } from "node:test";
import { feedDocumentId, InMemoryMemoryStore, ingestMemoryFeed, type MemorySourcePuller } from "@omega/memory";
import { main } from "./directory-puller.ts";

test("one unreadable file fails alone; the rest are written under <feedId>::<key>", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const receipt = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "ok: false, 2 written, 1 failed",
    'acme-docs::archive.zip: No connector can read "file:///shared/archive.zip". Supported: tabular, pdf, html, text.',
    "acme-docs::travel.md: 1 chunks via text",
    "acme-docs::vendors.csv: 2 chunks via tabular"
  ]);
  assert.equal(receipt.documents.length, 3, "documentCount counts successes; documents lists every attempt");
  assert.equal(receipt.recordCount, 3);
  assert.equal(receipt.sourceKind, "filesystem");
});

test("a misbound feed never pulls; keys cannot forge ids; duplicates and the cap are warnings", async () => {
  let reached = false;
  const trap: MemorySourcePuller = { id: "trap", sourceKind: "trap", async *pull() { reached = true; } };
  const store = new InMemoryMemoryStore();
  await assert.rejects(
    ingestMemoryFeed(trap, { feedId: "f", binding: { scope: "workspace" }, actor: "a" }, { store }),
    { code: "MEMING_MISSING_BINDING" }
  );
  assert.equal(reached, false);
  assert.equal(feedDocumentId("acme-docs", "x::y\nz"), "acme-docs::x_yz");

  const text = (key: string) => ({ key, source: { uri: `file:///${key}.txt`, text: `note ${key}` } });
  const repeating: MemorySourcePuller = {
    id: "list",
    sourceKind: "list",
    async *pull() { yield text("a"); yield text("a"); yield text("b"); yield text("c"); }
  };
  const receipt = await ingestMemoryFeed(
    repeating,
    { feedId: "notes", binding: { scope: "org", orgId: "acme" }, actor: "a", maxDocuments: 2 },
    { store }
  );
  assert.equal(receipt.documentCount, 2);
  assert.equal(receipt.ok, false, "stopping at the cap is not success");
  assert.match(receipt.warnings[0]!, /yielded key "a" twice/);
  assert.match(receipt.warnings[1]!, /stopped at the 2-document cap/);
});
