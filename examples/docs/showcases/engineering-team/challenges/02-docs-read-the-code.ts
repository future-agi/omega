// Challenge 2 of "An engineering team of agents": the docs writers should show each helper as the
// engineers wrote it. Mark the docs subtask dependent: it then runs after the engineers, and its
// writers read their teammates' verified code.
import { runTeam } from "../team.ts";

export async function main(dir: string) {
  return runTeam({ dir }, (tree) => ({
    ...tree,
    decompose: async (node) => {
      const { subgoals } = await tree.decompose(node);
      return {
        subgoals: subgoals.map((subgoal) => subgoal.assignee === "docs-crew"
          ? { ...subgoal, independent: false } // (1)
          : subgoal)
      };
    }
  }));
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]!);
