// actor lands on the operation; redactContent drops the delete's `before` snapshot for a fingerprint,
// while the earlier put still holds the content.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./actor-and-redact.ts";

test("actor is recorded and redactContent hides only the delete's copy", async () => {
  const rows = await main();
  assert.deepEqual(rows.map((row) => [row.kind, row.actor]), [
    ["record.put", "support-bot"],
    ["record.put", "-"],
    ["record.delete", "support-bot"],
    ["record.delete", "-"]
  ]);
  assert.equal(rows[2]!.content, "Card ends in 4242.");
  assert.match(rows[3]!.content, /^\(redacted: [0-9a-f]{64}\)$/);
  assert.equal(rows[1]!.content, "Card ends in 1881.", "the put operation still holds the content");
});

test("the core SQLite store applies redactContent and can scrub earlier entries", async () => {
  const { SqliteMemoryStore } = await import("@omega/core");
  const { SqliteVectorMemoryStore } = await import("@omega/memory");
  const core = await SqliteMemoryStore.open(":memory:");
  const record = await core.put({ scope: "global", content: "Card ends in 4242.", tags: [], importance: 0.5 });
  await core.delete(record.id, { redactContent: true });
  const deletion = (await core.listOperations()).find((op) => op.kind === "record.delete");
  assert.equal(deletion?.before, undefined, "the delete entry keeps no copy of the record");
  assert.deepEqual(deletion?.metadata, { redacted: true }, "and no digest of it: SQLite holds no key");
  assert.equal(JSON.stringify(deletion).includes("Sha256"), false, "no beforeSha256 or afterSha256");
  await core.redactMemoryOperations(record.id);
  const logged = JSON.stringify(await core.listOperations());
  assert.equal(logged.includes("Card ends in 4242."), false, "no entry keeps the content");
  core.close();
  const vector = await SqliteVectorMemoryStore.open(":memory:");
  assert.equal("listOperations" in vector, false, "SqliteVectorMemoryStore keeps no operation log");
  await vector.close();
});
