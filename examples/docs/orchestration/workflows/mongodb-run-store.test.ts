// The Mongo run store keeps a run across store instances, with the documented indexes created first.
// A small in-memory collection stands in for the driver's: equality filters, one $set, sort.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./mongodb-run-store.ts";

type Doc = Record<string, unknown>;
class Collection {
  readonly docs = new Map<string, Doc>();
  readonly indexes: Array<{ spec: Record<string, number>; name: string }> = [];
  async createIndex(spec: Record<string, 1 | -1>, options: { name: string }) { this.indexes.push({ spec, name: options.name }); }
  private pick(filter: Doc) {
    return [...this.docs.values()].filter((doc) => Object.entries(filter).every(([key, want]) =>
      typeof want === "object" && want !== null ? doc[key] !== (want as Doc).$ne : doc[key] === want));
  }
  async findOne(filter: Doc) { return structuredClone(this.pick(filter)[0] ?? null); }
  async insertOne(doc: Doc) { this.docs.set(doc._id as string, structuredClone(doc)); }
  async updateOne(filter: Doc, update: Doc) {
    const doc = this.pick(filter)[0];
    if (doc) Object.assign(doc, update.$set);
    return { matchedCount: doc ? 1 : 0 };
  }
  find(filter: Doc) {
    let order: Record<string, number> = {};
    const cursor = {
      sort: (spec: Record<string, number>) => { order = spec; return cursor; },
      toArray: async () => structuredClone(this.pick(filter).sort((a, b) => {
        for (const key of Object.keys(order)) if (a[key] !== b[key]) return (a[key] as string) < (b[key] as string) ? -1 : 1;
        return 0;
      }))
    };
    return cursor;
  }
  async deleteMany(filter: Doc) { for (const doc of this.pick(filter)) this.docs.delete(doc._id as string); }
}

test("indexes are created, then a saved run is read and listed", async () => {
  const collection = new Collection();
  const result = await main(collection);
  assert.deepEqual(collection.indexes.map((index) => index.name), ["omega_run_status_created", "omega_run_events"]);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.listed, [result.id]);
});
