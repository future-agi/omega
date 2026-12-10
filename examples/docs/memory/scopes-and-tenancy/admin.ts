// Admin reads and deletes. Without an identity, list() and delete() act for every tenant; a call made for
// one tenant passes its identity, lists what the recall rule shows it and deletes only its own records, and an
// offboarding job, an administrator's, lists everything and selects the tenant's own records before deleting.
import {
  filterMemoryRecordsForScopeIdentity,
  InMemoryMemoryStore,
  type MemoryRecord
} from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const put = (record: Partial<MemoryRecord>) =>
    store.put({ tags: [], importance: 0.5, ...record } as MemoryRecord);
  const acmePolicy = await put({ scope: "org", orgId: "acme", content: "Acme refund policy." });
  await put({ scope: "org", orgId: "globex", content: "Globex refund policy." });
  await put({ scope: "user", ownerId: "alice", orgId: "acme", content: "Alice wants email." });
  const hours = await put({ scope: "global", content: "Support hours are 09:00 to 17:00 UTC." });

  const everything = await store.list(); // (1)
  const asAcme = await store.list(undefined, { identity: { orgId: "acme" } }); // (2)
  const sameRule = filterMemoryRecordsForScopeIdentity(everything, { orgId: "acme" }); // (3)
  const refused = await store.delete(acmePolicy.id, { identity: { orgId: "globex" } }); // (4)
  const kept = await store.delete(hours.id, { identity: { orgId: "acme" } }); // (5)
  const ownedByAcme = everything.filter((record) => record.orgId === "acme"); // (6)
  for (const record of ownedByAcme) await store.delete(record.id);

  const show = (records: MemoryRecord[]) => records.map((record) => record.content).join(" | ");
  console.log(`list():          ${show(everything)}`);
  console.log(`list as acme:    ${show(asAcme)}`);
  console.log(`same rule, held: ${show(sameRule)}`);
  console.log(`globex deletes acme's policy: ${refused}`);
  console.log(`acme deletes the global hours: ${kept}`);
  console.log(`after offboarding acme: ${show(await store.list())}`);
}

if (process.argv[1] === import.meta.filename) await main();
