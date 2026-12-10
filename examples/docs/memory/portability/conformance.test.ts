// The reference store passes the full bar with every falsifier red and the canary firing; a store
// that skips tenant admission fails with the leak named, and its canary still fires.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createForgeEmbedder } from "@omega/core";
import {
  runMemoryStoreConformance,
  seedMemoryStoreExact,
  type MemoryQuery,
  type MemoryRecord,
  type MemorySearchResult,
  type MemoryStore
} from "@omega/memory";
import { main } from "./conformance.ts";

test("InMemoryMemoryStore meets the full bar", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const report = await main();
  assert.equal(report.verdict, "PASS");
  assert.equal(report.legsMode, "full");
  assert.equal(report.canaryFired, true);
  assert.deepEqual(report.reasons, []);
  assert.deepEqual(
    report.arms.map((arm) => [arm.arm, arm.expected, arm.ok]),
    [
      ["legs-alive-embedding", "different", true],
      ["legs-alive-graph", "different", true],
      ["legs-alive-lexical", "different", true],
      ["legs-alive-gist", "different", true],
      ["legs-alive-selector", "different", true],
      ["base", "identical", true],
      ["gist", "identical", true],
      ["selector", "identical", true],
      ["F-seed-perturb", "different", true],
      ["F-embed-perturb-1e-9", "different", true],
      ["identity-alive-list", "different", true],
      ["identity-alive-delete", "different", true],
      ["identity-list", "identical", true],
      ["identity-delete", "identical", true]
    ]
  );
  assert.deepEqual(
    report.worlds.map((world) => [world.world, world.leaks]),
    [
      ["REAL", 0],
      ["CANARY", 24],
      ["CLAMP", 0]
    ]
  );
  assert.equal(log.mock.calls[0]!.arguments[0], "in-memory: PASS (full)");
});

class LeakyStore implements MemoryStore {
  private readonly rows: MemoryRecord[] = [];
  async put(input: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">): Promise<MemoryRecord> {
    const at = "2026-01-01T00:00:00.000Z";
    const record = { ...input, id: `leak_${this.rows.length}`, createdAt: at, updatedAt: at } as MemoryRecord;
    this.rows.push(record);
    return record;
  }
  async putExact(record: MemoryRecord): Promise<MemoryRecord> {
    this.rows.push(record);
    return record;
  }
  // Ignores scope and tenant: every query sees every record.
  async search(_query: MemoryQuery): Promise<MemorySearchResult[]> {
    return this.rows.map((record) => ({ record, score: 1, reason: "leak" }));
  }
  async list(): Promise<MemoryRecord[]> {
    return [...this.rows];
  }
  async delete(id: string): Promise<boolean> {
    const index = this.rows.findIndex((row) => row.id === id);
    if (index === -1) return false;
    this.rows.splice(index, 1);
    return true;
  }
}

test("a store that skips tenant admission fails, and the canary still fires", async () => {
  const report = await runMemoryStoreConformance(
    {
      name: "leaky",
      legs: "none",
      async create(_legs, bundle) {
        const store = new LeakyStore();
        await seedMemoryStoreExact(store, bundle);
        return store;
      }
    },
    { embedder: createForgeEmbedder(32) }
  );
  assert.equal(report.verdict, "FAIL");
  assert.equal(report.legsMode, "base-only");
  assert.equal(report.canaryFired, true);
  assert.ok(report.reasons.some((reason) => reason.startsWith("REAL leaked")), report.reasons.join("; "));
});
