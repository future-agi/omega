// Challenge 1 of "An engineering team of agents": the CI machine runs two jobs at a time, so the
// team may run at most two subtasks at once. The plan and every check stay the same.
import { runTeam } from "../team.ts";

export async function main(dir: string) {
  return runTeam({ dir }, (tree) => ({
    ...tree,
    fanOut: { ...tree.fanOut!, policy: { maxConcurrency: 2 } } // (1)
  }));
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]!);
