/**
 * Erasure must reach the operation log wherever the store itself removes content: an expiry purge, a
 * re-ingest that replaces a document's chunks, and snapshot entries recorded in the log before the erasure.
 */
import { describe, expect, it } from "vitest";
import { ingestMemoryDocument, type MemoryDocument } from "./ingest/index.js";
import { InMemoryMemoryStore } from "./stores/memory.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { recordOperationalLesson } from "./memory-operational-lessons.js";
import { purgeExpired } from "./memory-expired-purge.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function document(text: string): MemoryDocument {
  return {
    id: "handbook",
    title: "Handbook",
    text,
    tags: ["handbook"],
    binding: { scope: "workspace", workspaceId: "acme" },
    provenance: { sourceUri: "file://handbook.md", channel: "test", actor: "importer" }
  };
}

describe("erasure reaches the operation log", () => {
  it("an expiry purge leaves no purged content in the operation log", async () => {
    const store = new InMemoryMemoryStore();
    const t0 = Date.parse("2026-01-01T00:00:00.000Z");
    await recordOperationalLesson(store, {
      content: "AVOID: command `shell` FAILED with error `SECRET-PURGED-TOKEN`.",
      tags: ["failure"],
      importance: 0.9,
      agentId: "agent-a",
      now: () => t0
    });
    const result = await purgeExpired(store, { apply: true, now: () => t0 + 30 * DAY_MS });
    expect(result.deleted).toBe(1);
    expect(JSON.stringify(await store.listOperations())).not.toContain("SECRET-PURGED-TOKEN");
  });

  it("re-ingesting a document leaves no replaced chunk text in the operation log", async () => {
    const store = new InMemoryMemoryStore();
    await ingestMemoryDocument(document("Expenses over $500 need approval. OLD-RULE-TEXT"), { store });
    await ingestMemoryDocument(document("Expenses over $1,000 need director approval."), { store });
    const records = await store.list();
    expect(records.some((record) => record.content.includes("OLD-RULE-TEXT"))).toBe(false);
    expect(JSON.stringify(await store.listOperations())).not.toContain("OLD-RULE-TEXT");
  });

  it("a snapshot restore recorded before an erasure no longer keeps the erased content", async () => {
    const store = new InMemoryMemoryStore();
    const record = await store.put({ scope: "user", ownerId: "alice", content: "KEEP-ME 555", tags: [], importance: 0.5 });
    const other = await store.put({ scope: "user", ownerId: "alice", content: "STAYS 777", tags: [], importance: 0.5 });
    await store.restoreSnapshot(await store.exportSnapshot());
    const receipt = await verifiablyDeleteMemory(store, record.id);
    expect(receipt.verified).toBe(true);
    const log = JSON.stringify(await store.listOperations());
    expect(log).not.toContain("KEEP-ME");
    // Only the erased record is scrubbed: the other record's history is intact.
    expect(log).toContain("STAYS 777");
    expect((await store.list()).map((item) => item.id)).toEqual([other.id]);
  });
});
