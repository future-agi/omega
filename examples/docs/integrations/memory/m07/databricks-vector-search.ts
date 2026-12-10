// The smallest DatabricksVectorSearchMemoryStore program: write two records to existing
// direct-access indexes and recall one. The workspace, token and index names come from the
// environment.
import { DatabricksVectorSearchMemoryStore } from "@omega/memory";

const NOTES = [
  { content: "Invoices above 50,000 USD need a second signature.", importance: 0.9 },
  { content: "The espresso machine is descaled every March.", importance: 0.4 }
];

export async function main() {
  const env = process.env;
  const workspaceUrl = env.DATABRICKS_WORKSPACE_URL;
  const token = env.DATABRICKS_TOKEN;
  const recordsIndex = env.DATABRICKS_RECORDS_INDEX;
  const vectorsIndex = env.DATABRICKS_VECTORS_INDEX;
  if (!workspaceUrl || !token || !recordsIndex || !vectorsIndex) {
    throw new Error("Set DATABRICKS_WORKSPACE_URL, DATABRICKS_TOKEN and both index names.");
  }
  const store = await DatabricksVectorSearchMemoryStore.open({
    databricks: { workspaceUrl, token }, // (1)
    recordsIndex, // (2)
    vectorsIndex
  });
  for (const note of NOTES) {
    await store.put({ ...note, scope: "workspace", workspaceId: "acme", tags: [] }); // (3)
  }
  const hits = await store.search({
    text: "Which invoices need a second signature?",
    scopes: ["workspace"],
    workspaceId: "acme"
  }); // (4)
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`);
  await store.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
