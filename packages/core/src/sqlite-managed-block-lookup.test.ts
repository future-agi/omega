import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { SqliteMemoryStore } from "./sqlite.js";

it("seeks exact managed tags through migration, retagging and snapshot replacement", async () => {
  const root = path.resolve(".omega");
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, "sqlite-block-tags-"));
  const file = path.join(dir, "fixture.sqlite");
  const tag = "omega:working:v1:" + "a".repeat(64);
  let store = await SqliteMemoryStore.open(file);
  const db = () => (store as unknown as { db: DatabaseSync }).db;
  try {
    // Reopen a pre-index schema containing both a match and unrelated blocks.
    db().exec(`DROP TRIGGER IF EXISTS omega_managed_block_tags_insert; DROP TRIGGER IF EXISTS omega_managed_block_tags_update;
      DROP TRIGGER IF EXISTS omega_managed_block_tags_delete; DROP TABLE IF EXISTS omega_managed_block_tags;`);
    const input = { scope: "session" as const, label: "notes", content: "synthetic fixture" };
    for (let i = 0; i < 32; ++i) await store.createBlock({ ...input, tags: [`${tag}-${i}`] });
    const match = await store.createBlock({ ...input, tags: ["ordinary", tag] });
    store.close();
    store = await SqliteMemoryStore.open(file);
    const snapshot = await store.exportSnapshot();

    async function lookup(expectedIds: string[]) {
      // Explain the statement the connector actually executes, not a hand-written equivalent.
      const handle = db(), prepare = handle.prepare.bind(handle);
      let rowsRead = 0;
      const spy = vi.spyOn(handle, "prepare").mockImplementation((sql) => {
        const stmt = prepare(sql), all = stmt.all.bind(stmt);
        vi.spyOn(stmt, "all").mockImplementation((...args) => {
          const rows = all(...args);
          rowsRead += rows.length;
          return rows;
        });
        return stmt;
      });
      try {
        const found = await store.listBlocks({ tags: [tag], scope: "session" });
        expect(found.map((block) => block.id)).toEqual(expectedIds);
        expect(rowsRead).toBe(expectedIds.length);
        expect(spy.mock.calls).toHaveLength(1);
        const sql = spy.mock.calls[0]![0];
        const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(tag).map((row) => row.detail).join("\n");
        expect(plan).toMatch(/SEARCH t USING PRIMARY KEY \(tag=\?\)/);
        expect(plan).toMatch(/SEARCH b USING INDEX .* \(id=\?\)/);
        expect(plan).not.toMatch(/SCAN /);
      } finally { spy.mockRestore(); }
    }

    await lookup([match.id]);
    await store.updateBlock(match.id, { tags: ["ordinary"] });
    await lookup([]);
    const transient = await store.createBlock({ ...input, tags: [tag] });
    await lookup([transient.id]);
    await store.restoreSnapshot(snapshot);
    await lookup([match.id]);
    // An obsolete membership could otherwise hide behind the join after its block was removed.
    expect(db().prepare("SELECT block_id FROM omega_managed_block_tags WHERE tag = ?").all(tag))
      .toEqual([{ block_id: match.id }]);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
