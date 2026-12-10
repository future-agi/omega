// weight is clamped to [0, 1], a NaN weight is refused, ids are not checked, and deleteLink removes one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./links.ts";

test("link fields do what the page says", async () => {
  const { link, refused, deleted, remaining } = await main();
  assert.equal(link.kind, "updates");
  assert.equal(link.weight, 1);
  assert.equal(link.label, "new opening hours");
  assert.match(refused, /^Refusing to store a memory link the read path would reject \(weight must be finite/);
  assert.equal(deleted, true);
  assert.deepEqual(remaining.map((l) => l.id), [link.id]);
});

test("an omitted weight is 0.7", async () => {
  const { InMemoryMemoryStore } = await import("@omega/memory");
  const store = new InMemoryMemoryStore();
  const link = await store.createLink({ sourceId: "a", targetId: "b", kind: "about" });
  assert.equal(link.weight, 0.7);
});
