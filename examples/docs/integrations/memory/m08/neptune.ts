// The smallest NeptuneMemoryStore program: two records into an Amazon Neptune cluster, then a
// search that finds one of them.
import { NeptuneMemoryStore, awsCredentialsFromEnvironment } from "@omega/memory";

const NOTES = [
  "Invoices above 50,000 USD need a second signature.",
  "Espresso machines get descaled every March."
];
const ACME = { scope: "workspace", workspaceId: "acme" } as const;
const CLUSTER = "https://my-cluster.cluster-abc123.us-east-1.neptune.amazonaws.com:8182";

export async function main(endpoint = CLUSTER) {
  const credentials = awsCredentialsFromEnvironment(); // (1)
  if (credentials === undefined) throw new Error("Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY");
  const neptune = { endpoint, region: "us-east-1", credentials }; // (2)
  const store = await NeptuneMemoryStore.open({ neptune });
  for (const content of NOTES) {
    await store.put({ ...ACME, content, tags: [], importance: 0.5 });
  }
  const hits = await store.search({
    text: "Which invoices need a second signature?",
    scopes: ["workspace"],
    workspaceId: "acme"
  });
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`); // (3)
  await store.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
