import {
  InMemoryMemoryStore,
  citeMemoryUsage,
  decideTemporalRetention,
  readMemoryUsage,
  readRetentionClass,
  withMemoryUsage,
  withRetentionClass
} from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const policy = await store.put({ scope: "global", content: "Invoices are due in 30 days.",
    tags: [], importance: 0.9 });
  const taught = await store.put({ scope: "global", content: "Invoices are due in 30 days.",
    tags: [], importance: 0.9, metadata: withRetentionClass(undefined, "taught") }); // (1)

  const cited = citeMemoryUsage(readMemoryUsage(taught.metadata), "2026-07-01T00:00:00.000Z");
  const usage = readMemoryUsage(withMemoryUsage(taught.metadata, cited)); // (2)

  const verdict = (metadata = policy.metadata) => decideTemporalRetention({
    retentionClass: readRetentionClass(metadata), // (3)
    anchoredAt: "2026-01-01T00:00:00.000Z",
    now: "2026-07-29T00:00:00.000Z"
  });
  const unstamped = verdict();
  const stamped = verdict(taught.metadata);
  console.log(`no class stamped: ${unstamped.retentionClass}, ${unstamped.verdict}`);
  console.log(`stamped taught: ${stamped.retentionClass}, ${stamped.verdict}`);
  console.log(`after one citation: ${JSON.stringify(usage)}`);
  return { unstamped, stamped, usage };
}

if (process.argv[1] === import.meta.filename) await main();
