// RunSocietyTreeOptions: runtimeOptions, initialSubSocietyCharters, spanOfControl,
// maxFlatRoleSlots and maxWallClockMs, and the policy argument. Two seeded teams under one root,
// then the width checks.
import { runSocietyTree, type RunSocietyTreeOptions } from "@omega/core";
import { charter } from "../charter.ts";
import { base, CANDIDATES } from "../crew.ts";

async function tree(options: Partial<RunSocietyTreeOptions>) {
  let serial = 0;
  try {
    const result = await runSocietyTree(charter("Choose a database", 2), CANDIDATES,
      { societyId: "db-choice", quorum: 1 }, { // (1)
        runtimeOptions: base(), // (2)
        idGen: () => `team-${++serial}`,
        ...options
      });
    return `${result.metrics.totalNodes} nodes, ${result.rootResult.subResults.size} teams, ` +
      `${result.rootResult.terminationReason}`;
  } catch (error) {
    return `${(error as Error).name}: ${(error as Error).message}`;
  }
}

export async function main() {
  const teams = [charter("Research Postgres", 1), charter("Research SQLite", 1)];
  return {
    rootOnly: await tree({}),
    seeded: await tree({ initialSubSocietyCharters: teams }), // (3)
    seedWithoutDepth: await tree({ initialSubSocietyCharters: [charter("Research Postgres", 0)] }),
    tooManyTeams: await tree({
      initialSubSocietyCharters: teams,
      spanOfControl: 1,
      maxFlatRoleSlots: 2
    }),
    tooManyRoles: await tree({ maxFlatRoleSlots: 1 }), // (4)
    badWallClock: await tree({ maxWallClockMs: -1 }),
    outOfTime: await tree({
      maxWallClockMs: 50,
      runtimeOptions: {
        ...base(),
        workerExecutor: async () => new Promise((resolve) => setTimeout(() => resolve("late"), 200))
      }
    })
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
