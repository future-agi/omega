// RunSocietyTreeOptions: verifyNode and maxDepth. A verifier that rejects the root's first answer:
// with depth left the tree grows a helper team; with none, the root fails.
import { runSocietyTree, type RunSocietyTreeOptions } from "@omega/core";
import { charter } from "../charter.ts";
import { base, CANDIDATES } from "../crew.ts";

async function tree(depthRemaining: number, options: Partial<RunSocietyTreeOptions> = {}) {
  const checked: string[] = [];
  let serial = 0;
  const result = await runSocietyTree(charter("Choose a database", depthRemaining), CANDIDATES,
    { societyId: "db-choice" }, {
      runtimeOptions: base(),
      idGen: () => `team-${++serial}`,
      verifyNode: async ({ nodeId, artifact }) => { // (1)
        checked.push(nodeId);
        return checked.length === 1
          ? { ok: false, reason: "no write-throughput numbers" }
          : { ok: artifact.length > 0 };
      },
      ...options
    });
  return {
    succeeded: result.rootResult.succeeded,
    nodes: result.metrics.totalNodes,
    helpers: [...result.rootResult.subResults.values()].map((helper) => helper.terminationReason),
    checked
  };
}

export async function main() {
  return {
    depthLeft: await tree(2), // (2)
    noDepth: await tree(0),
    capped: await tree(2, { maxDepth: 0 }) // (3)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
