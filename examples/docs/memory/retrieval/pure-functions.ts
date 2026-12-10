// The ranking law is also a set of pure functions over records you already hold: no store needed.
import {
  admittedMemoryRecords,
  createMemoryRecord,
  planMemoryRecallSearch,
  resolveMemoryRetrievalPlan,
  searchMemoryRecords,
  type MemoryQuery
} from "@omega/memory";

export async function main() {
  const records = [
    createMemoryRecord({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.5,
      content: "Build 8f3ab29c04de17b5 failed on the arm64 runner." }),
    createMemoryRecord({ scope: "workspace", workspaceId: "acme", tags: [], importance: 0.5,
      content: "The arm64 runner is shared with the nightly build." }),
    createMemoryRecord({ scope: "workspace", workspaceId: "globex", tags: [], importance: 0.5,
      content: "Globex builds run on arm64 too." })
  ];
  const planned = planMemoryRecallSearch("why did build 8f3ab29c04de17b5 fail"); // (1)
  const query: MemoryQuery = { ...planned, scopes: ["workspace"], workspaceId: "acme" };

  const admitted = admittedMemoryRecords(records, query); // (2)
  const results = searchMemoryRecords(records, query); // (3)
  const plan = resolveMemoryRetrievalPlan(query); // (4)
  console.log(`planned: ${JSON.stringify(planned)}`);
  console.log(`admitted: ${admitted.length} of ${records.length}`);
  console.log(`results: ${results.map((result) => result.record.content).join(" | ")}`);
  console.log(`law: ${plan?.strategy} (${plan?.selection})`);
  return { planned, admitted, results, plan };
}

if (process.argv[1] === import.meta.filename) await main();
