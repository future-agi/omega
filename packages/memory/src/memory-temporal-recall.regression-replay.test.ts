import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";
import { createBitemporalEnvelope, planSupersession, withBitemporalEnvelope } from "./temporal/index.js";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
const first = createBitemporalEnvelope({ validFrom: "2020-01-01T00:00:00Z", recordedAt: "2020-01-02T00:00:00Z", coverage: "asserted" });
const next = createBitemporalEnvelope({ validFrom: "2020-03-01T00:00:00Z", recordedAt: "2020-03-05T00:00:00Z", coverage: "asserted" });
const query = { text: "approval policy", scopes: ["workspace" as const], workspaceId: "fixture", limit: 10 };
async function world() {
  const dir = await mkdtemp(join(tmpdir(), "t0b-temporal-")); dirs.push(dir);
  const file = join(dir, "memory.json");
  const options = { embedder: { embed: () => [1, 0] }, selector: null, lexical: true };
  const store = new FileMemoryStore(file, options);
  const old = await store.put({ scope: "workspace", workspaceId: "fixture", content: "approval policy A", tags: [], importance: 0.8, metadata: withBitemporalEnvelope(undefined, first) });
  const fresh = await store.put({ scope: "workspace", workspaceId: "fixture", content: "approval policy B", tags: [], importance: 0.8, metadata: withBitemporalEnvelope(undefined, next) });
  const plan = planSupersession({ id: old.id, envelope: first, authority: "human" }, { id: fresh.id, envelope: next, authority: "human" });
  await store.search(query); // Warm the pre-succession retrieval indexes.
  await store.applyTemporalEnvelope(old.id, plan.heldEnvelope);
  await store.applyTemporalEnvelope(fresh.id, plan.incomingEnvelope);
  return { store, file, options, old, fresh, plan };
}

describe("R7 supersession across warm indexes and file replay", () => {
  it("preserves distinct valid-time and observed-time answers after restart", async () => {
    const { store, file, options, old, fresh } = await world();
    for (const reader of [store, new FileMemoryStore(file, options)]) {
      const ids = async (asOf?: { validTime: string; transactionTime: string }) => (await reader.search({ ...query, ...(asOf ? { asOf } : {}) })).map((h) => h.record.id);
      expect(await ids()).toEqual([fresh.id]);
      expect(await ids({ validTime: "2020-02-01T00:00:00Z", transactionTime: "2020-02-01T00:00:00Z" })).toEqual([old.id]);
      expect(await ids({ validTime: "2020-03-03T00:00:00Z", transactionTime: "2020-03-03T00:00:00Z" })).toEqual([old.id]);
      expect(await ids({ validTime: "2020-03-03T00:00:00Z", transactionTime: "2020-04-01T00:00:00Z" })).toEqual([fresh.id]);
      expect((await reader.list()).length).toBe(2);
    }
  });

  it("does not reopen a superseded fact when a delayed stale envelope is replayed", async () => {
    const { store, file, options, old, fresh } = await world();
    // A delayed old writer has a previously valid envelope, not new authority to retract succession.
    await store.applyTemporalEnvelope(old.id, first);
    expect((await new FileMemoryStore(file, options).search(query)).map((h) => h.record.id)).toEqual([fresh.id]);
  });

  it("keeps an acknowledged tombstone when a stale temporal writer resumes", async () => {
    const { store, file, options, old, plan } = await world();
    const stale = new FileMemoryStore(file, options); await stale.list();
    expect(await store.delete(old.id)).toBe(true);
    expect(await stale.applyTemporalEnvelope(old.id, plan.heldEnvelope)).toBeUndefined();
    expect((await new FileMemoryStore(file, options).list()).some((r) => r.id === old.id)).toBe(false);
  });

  it("replayed portable operation IDs cannot duplicate accepted records or audit entries", async () => {
    const { store, file, options } = await world();
    const records = await store.list(); const operations = await store.listOperations();
    const imported = new FileMemoryStore(join(file, "..", "import.json"), options);
    const state = { records, operations, blocks: [], links: [] };
    await imported.importPortableState(state);
    // The public import contract refuses collisions rather than silently minting new IDs.
    await expect(imported.importPortableState(state)).rejects.toThrow(/collision/);
    expect((await imported.list()).map((r) => r.id).sort()).toEqual(records.map((r) => r.id).sort());
    expect((await imported.listOperations()).map((op) => op.id).sort()).toEqual(operations.map((op) => op.id).sort());
  });
});
