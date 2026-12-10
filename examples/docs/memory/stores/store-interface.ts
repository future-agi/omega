// The four MemoryStore calls. search applies the tenant rules; list and delete do not. There is no
// get-by-id or update call: filter list() by id, and replace a record with delete then put.
import { InMemoryMemoryStore, type MemoryStore } from "@omega/memory";

export async function main(store: MemoryStore = new InMemoryMemoryStore()) {
  // Any MemoryStore answers the same: store-interface.docker.test.ts passes Redis and MongoDB stores.
  const note = await store.put({
    scope: "user",
    ownerId: "ada",
    content: "Ada prefers aisle seats.",
    tags: ["seats"],
    importance: 0.8
  });

  const query = { text: "aisle seats", scopes: ["user" as const] };
  const anonymous = await store.search(query); // (1)
  const forAda = await store.search({ ...query, ownerId: "ada" });
  const listed = await store.list("user"); // (2)
  const byId = listed.find((record) => record.id === note.id); // (3)

  await store.delete(note.id); // (4)
  const updated = await store.put({ ...note, content: "Ada prefers window seats." });
  return {
    anonymous: anonymous.length,
    forAda: forAda.map((hit) => hit.record.content),
    listed: listed.length,
    byId: byId?.content,
    deletedAgain: await store.delete(note.id), // (5)
    now: (await store.list()).map((record) => record.content),
    newId: updated.id !== note.id
  };
}

if (process.argv[1] === import.meta.filename) await main();
