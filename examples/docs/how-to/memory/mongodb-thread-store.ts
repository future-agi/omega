// Source: how-to/memory/keep-conversations-in-mongodb.md
import { MongoThreadStore, MONGO_THREAD_INDEXES } from "@omega/core";
import type { MongoThreadCollection, MongoThreadCursor } from "@omega/core";

type Doc = Record<string, unknown>;

// A stand-in for `db.collection("omega_threads")` from the MongoDB driver, so this runs with no network.
export function fakeCollection(): MongoThreadCollection & { docs: Doc[] } {
  const docs: Doc[] = [];
  const matches = (doc: Doc, filter: Record<string, string | number>) =>
    Object.entries(filter).every(([key, value]) => doc[key] === value);
  return {
    docs,
    find(filter) {
      let order = 1;
      let max = Infinity;
      const cursor: MongoThreadCursor = {
        sort: (spec) => { order = spec.seq ?? 1; return cursor; },
        limit: (n) => { max = n; return cursor; },
        toArray: async () =>
          docs.filter((doc) => matches(doc, filter))
            .sort((a, b) => (Number(a.seq) - Number(b.seq)) * order)
            .slice(0, max)
            .map((doc) => ({ ...doc }))
      };
      return cursor;
    },
    async insertOne(doc) {
      const clash = docs.some((d) => d.kind === doc.kind && d.sessionId === doc.sessionId && d.seq === doc.seq);
      if (clash) throw { code: 11000 };
      docs.push({ ...doc });
      return {};
    },
    async deleteMany(filter) {
      for (let i = docs.length - 1; i >= 0; i--) if (matches(docs[i] as Doc, filter)) docs.splice(i, 1);
      return {};
    },
    async createIndex() {
      return {};
    }
  };
}

export async function main() {
  const collection = fakeCollection(); // with the driver: db.collection("omega_threads")
  const store = new MongoThreadStore({ collection, maxMessages: 20 });

  await store.append("session-1", [{ role: "user", content: "My order is late." }]);
  await store.append("session-1", [{ role: "assistant", content: "I can look into that." }]);

  const thread = await store.load("session-1");
  console.log(thread.map((message) => `${message.role}: ${String(message.content)}`).join("\n"));

  await store.clear("session-1");
  return { thread, remaining: collection.docs.length, indexName: MONGO_THREAD_INDEXES[0]?.name };
}
