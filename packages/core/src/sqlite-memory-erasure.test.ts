import { describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// cap:558 / doc:488: SqliteMemoryStore.delete ignored `redactContent` and had no way to scrub earlier
// operation-log entries, so a verified erasure on it always left the content in the log and reported
// `auditContentResidual: true`.

const SECRET = "patient record 4471: diagnosis withheld";

describe("SqliteMemoryStore erasure", () => {
  it("verifiablyDeleteMemory leaves no content in the operation log", async () => {
    const store = await SqliteMemoryStore.open(":memory:");
    try {
      const saved = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: SECRET, tags: [], importance: 0.5 });
      const keep = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "unrelated note", tags: [], importance: 0.5 });

      const receipt = await verifiablyDeleteMemory(store, saved.id);

      expect(receipt.verified).toBe(true);
      expect(receipt.auditContentResidual).toBe(false);
      const operations = await store.listOperations();
      expect(JSON.stringify(operations)).not.toContain("diagnosis withheld");
      const forRecord = operations.filter((operation) => operation.memoryId === saved.id);
      expect(forRecord.map((operation) => operation.kind)).toEqual(["record.put", "record.delete"]);
      for (const operation of forRecord) {
        expect(operation.before).toBeUndefined();
        expect(operation.after).toBeUndefined();
        expect(operation.metadata).toMatchObject({ redacted: true });
      }
      // Other records' history is untouched.
      const other = operations.find((operation) => operation.memoryId === keep.id);
      expect(other?.after).toMatchObject({ content: "unrelated note" });
    } finally {
      store.close();
    }
  });

  it("delete with redactContent logs no content and no digest of it, and redaction is idempotent", async () => {
    const store = await SqliteMemoryStore.open(":memory:");
    try {
      const saved = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: SECRET, tags: [], importance: 0.5 });
      expect(await store.delete(saved.id, { redactContent: true })).toBe(true);
      const deleteOp = (await store.listOperations()).find((operation) => operation.kind === "record.delete");
      expect(deleteOp?.before).toBeUndefined();
      expect(deleteOp?.metadata).toEqual({ redacted: true }); // SQLite holds no key: no digest of the record is logged
      expect(await store.redactMemoryOperations(saved.id)).toBe(1); // the put's `after`
      expect(await store.redactMemoryOperations(saved.id)).toBe(0);
      // Without the option, delete still logs the record as it was (unchanged default).
      const plain = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "plain", tags: [], importance: 0.5 });
      await store.delete(plain.id);
      const plainDelete = (await store.listOperations()).find(
        (operation) => operation.kind === "record.delete" && operation.memoryId === plain.id
      );
      expect(plainDelete?.before).toMatchObject({ content: "plain" });
    } finally {
      store.close();
    }
  });
});
