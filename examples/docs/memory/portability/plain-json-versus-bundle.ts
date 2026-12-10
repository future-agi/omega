// The same edit made to two backups of one store: a plain JSON copy of the records, and a sealed
// portable bundle. Only the bundle can tell that it was changed.
import {
  InMemoryMemoryStore,
  exportPortableMemoryBundleFromStore,
  parsePortableMemoryBundle,
  serializePortableMemoryBundle,
  type MemoryRecord
} from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const content = "Invoices above 50000 USD need a second signature.";
  await store.put({ scope: "workspace", workspaceId: "acme", content, tags: [], importance: 0.9 });

  const plain = JSON.stringify(await store.list(), null, 2); // (1)
  const plainRecords = JSON.parse(plain.replace("50000", "500000")) as MemoryRecord[];

  const bundle = await exportPortableMemoryBundleFromStore(store, { exporterId: "acme" });
  const sealed = serializePortableMemoryBundle(bundle).replace("50000", "500000");
  const parsed = parsePortableMemoryBundle(sealed); // (2)

  console.log(`plain JSON after the edit: ${plainRecords[0]?.content}`);
  console.log(`sealed bundle after the edit: ok=${parsed.verification.ok}`);
  return { plainRecords, parsed };
}

if (process.argv[1] === import.meta.filename) await main();
