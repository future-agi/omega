// The "Smallest working example" of memory/scopes-and-tenancy: one store, two users of one org and
// one org-wide record. Each search sees only what its tenant ids open.
import { InMemoryMemoryStore, type MemoryQuery, type MemoryRecord } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const put = (record: Partial<MemoryRecord>) => // (1)
    store.put({ tags: [], importance: 0.5, ...record } as MemoryRecord);
  await put({ scope: "user", ownerId: "alice", orgId: "acme", content: "Alice likes Python." });
  await put({ scope: "user", ownerId: "bob", orgId: "acme", content: "Bob likes Ruby." });
  await put({ scope: "org", orgId: "acme", content: "Acme writes new services in Python." });

  const show = async (label: string, query: Omit<MemoryQuery, "text">) => {
    const hits = await store.search({ text: "likes Python Ruby services", ...query });
    console.log(`${label.padEnd(22)} ${JSON.stringify(hits.map((hit) => hit.record.content))}`);
  };
  await show("alice, user scope:", { scopes: ["user"], ownerId: "alice", orgId: "acme" }); // (2)
  await show("acme, org scope:", { scopes: ["org"], orgId: "acme" });
  await show("acme, user scope:", { scopes: ["user"], orgId: "acme" }); // (3)
  await show("globex, org scope:", { scopes: ["org"], orgId: "globex" });
  const owners = (await store.list("user")).map((record) => record.ownerId);
  console.log(`list("user") owners:  ${JSON.stringify(owners)}`); // (4)
}

if (process.argv[1] === import.meta.filename) await main();
