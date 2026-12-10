// Export a store as a sealed portable bundle, verify it offline, show that one edited character is
// caught and named, and that import refuses a bundle that does not verify.
import {
  InMemoryMemoryStore,
  exportPortableMemoryBundleFromStore,
  formatPortableMemoryVerification,
  importPortableMemoryBundle,
  serializePortableMemoryBundle,
  verifyPortableMemoryBundle
} from "@omega/memory";

export async function main() {
  const source = new InMemoryMemoryStore();
  const acme = { scope: "workspace" as const, workspaceId: "acme", tags: [], importance: 0.9 };
  await source.put({ ...acme, content: "Invoices above 50000 USD need a second signature." });
  await source.put({ ...acme, content: "Deploys need the staging smoke test first." });

  const exporterId = "ops@acme.example";
  const bundle = await exportPortableMemoryBundleFromStore(source, { exporterId });
  const text = serializePortableMemoryBundle(bundle); // (1)
  console.log(formatPortableMemoryVerification(verifyPortableMemoryBundle(JSON.parse(text))));

  const tampered = JSON.parse(text); // (2)
  const entry = tampered.entries[0];
  entry.record.content = entry.record.content.replace("50000", "500000");
  const check = verifyPortableMemoryBundle(tampered);
  console.log(`tampered: ok=${check.ok}`);
  for (const violation of check.violations) {
    const where = violation.seq === undefined ? "" : ` (entry ${violation.seq})`;
    console.log(`  ${violation.code}${where}`);
  }

  const target = new InMemoryMemoryStore();
  const refused = await importPortableMemoryBundle(tampered, target); // (3)
  const imported = await importPortableMemoryBundle(JSON.parse(text), target);
  console.log(`import tampered: refused=${refused.refused} imported=${refused.imported}`);
  console.log(`import original: refused=${imported.refused} imported=${imported.imported}`);
  return { bundle, check, refused, imported, target: await target.list() };
}

if (process.argv[1] === import.meta.filename) await main();
