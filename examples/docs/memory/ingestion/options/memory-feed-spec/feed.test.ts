import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, ingestMemoryFeed, type MemorySourcePuller } from "@omega/memory";
import { main } from "./feed.ts";

test("ids start with feedId, feed tags merge with the page's, and the cap stops the sync", async () => {
  assert.deepEqual(await main(), {
    ok: false,
    documentIds: ["hr-notes::onboarding", "hr-notes::travel"],
    warning:
      'Feed "hr-notes" stopped at the 2-document cap; the source has more. ' +
      "Raise maxDocuments deliberately rather than assuming this sync is complete.",
    record: { kind: "procedural", importance: 0.8, tags: ["hr", "onboarding"] }
  });
});

test("a feed that yields exactly maxDocuments is complete; feedId and actor are required", async () => {
  const two: MemorySourcePuller = {
    id: "two",
    sourceKind: "list",
    async *pull() {
      yield { key: "a", source: { uri: "file:///a.txt", text: "alpha" } };
      yield { key: "b", source: { uri: "file:///b.txt", text: "beta" } };
    }
  };
  const store = new InMemoryMemoryStore();
  const binding = { scope: "org", orgId: "acme" } as const;
  const receipt = await ingestMemoryFeed(two, { feedId: "f", binding, actor: "a", maxDocuments: 2 }, { store });
  assert.equal(receipt.ok, true);
  await assert.rejects(ingestMemoryFeed(two, { feedId: " ", binding, actor: "a" }, { store }), {
    code: "MEMING_INVALID_DOCUMENT"
  });
  await assert.rejects(ingestMemoryFeed(two, { feedId: "f", binding, actor: "" }, { store }), {
    code: "MEMING_INVALID_DOCUMENT"
  });
});
