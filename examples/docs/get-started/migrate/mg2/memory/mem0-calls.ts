// Move memory from Mem0: the four calls a Mem0 app makes, on an Omega store. search() applies the tenant
// rule by itself; list() and delete(id) do not, so the get_all and delete equivalents check the user.
import {
  filterMemoryRecordsForScopeIdentity,
  InMemoryMemoryStore,
  verifiablyDeleteMemory
} from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();

  // m.add("I love hiking in the Alps", user_id="alice")
  await store.put({
    scope: "user",
    ownerId: "alice",
    content: "I love hiking in the Alps",
    tags: [],
    importance: 0.5
  });
  await store.put({
    scope: "user",
    ownerId: "bob",
    content: "I love sailing",
    tags: [],
    importance: 0.5
  });

  // m.search("outdoor activities I love", filters={"user_id": "alice"})
  const hits = await store.search({
    text: "activities I love",
    scopes: ["user"],
    ownerId: "alice"
  });

  // m.get_all(filters={"user_id": "alice"})
  const users = await store.list("user"); // (1)
  const all = filterMemoryRecordsForScopeIdentity(users, { ownerId: "alice" });

  // m.delete(memory_id), on alice's behalf
  const receipt = await verifiablyDeleteMemory(store, all[0]!.id, { reason: "user asked" }); // (2)

  console.log(`search: ${hits.map((hit) => hit.record.content).join(" | ")}`);
  console.log(`get_all: ${all.map((record) => record.content).join(" | ")}`);
  console.log(`delete: found=${receipt.found} verified=${receipt.verified}`);
  return { hits, all, receipt, left: await store.list("user") };
}

if (process.argv[1] === import.meta.filename) await main();
