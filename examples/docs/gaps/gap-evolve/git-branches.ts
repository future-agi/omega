// Production "Evolution and self-improvement", branch populations on git: every variant is a real
// branch in its own worktree. A child branch forks from its parent and gains a trait only when the
// trait's verify command passes in the child's worktree; a trait that fails, or has no verify
// command, is dropped and never committed. The evaluator scores what each branch really holds.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitBranchStore, evolveBranchPopulation, type CapabilityArtifact } from "@omega/core";

const TRAITS: Record<string, CapabilityArtifact> = { // (1)
  retry: { files: [{ path: "traits/retry.txt", content: "3" }],
    verifyCommand: 'test "$(cat traits/retry.txt)" = 3' },
  cache: { files: [{ path: "traits/cache.txt", content: "size=64" }],
    verifyCommand: "grep -q ttl= traits/cache.txt" },
  note: { files: [{ path: "traits/note.txt", content: "be brief" }] }
};

export async function main() {
  const root = mkdtempSync(join(tmpdir(), "population-"));
  const repoDir = join(root, "repo");
  const who = ["-c", "user.name=you", "-c", "user.email=you@example.com"];
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repoDir, ...who, ...args], { encoding: "utf8" });
  execFileSync("git", ["init", "-q", "-b", "main", repoDir]);
  writeFileSync(join(repoDir, "agent.json"), '{"name":"desk"}\n');
  git("add", "-A");
  git("commit", "-q", "-m", "seed");

  const store = createGitBranchStore({ // (2)
    repoDir,
    worktreeRoot: join(root, "worktrees"),
    resolveCapability: { resolve: (id) => TRAITS[id] }
  });
  const traitsOn = (ref: string) => { // (3)
    const dir = join(store.pathFor(ref) ?? repoDir, "traits");
    return existsSync(dir) ? readdirSync(dir).map((f) => f.replace(".txt", "")) : [];
  };

  const result = await evolveBranchPopulation(
    [{ id: "desk", agentType: "desk", branchRef: "main", genome: [], generation: 0 }],
    {
      generations: 3,
      carryingCapacity: 2,
      branchStore: store,
      mutate: (_parent, generation) => (generation === 1 ? ["retry", "cache"] : ["note"]),
      evaluator: {
        evaluate: (v) => ({ successRate: traitsOn(v.branchRef).length / 2, sampleSize: 10 })
      }
    }
  );

  for (const [child, dropped] of store.dropped) {
    const committed = traitsOn(child).join(", ");
    console.log(`${child.padEnd(10)} committed [${committed}]  dropped [${dropped.join(", ")}]`);
  }
  const survivors = result.population.map((v) => `${v.id} [${v.genome.join(", ")}]`);
  console.log(`survivors: ${survivors.join("; ")}`);
  const branches = git("branch", "--format=%(refname:short)").trim().split("\n");
  console.log(`branches: ${branches.join(", ")}`);
  store.cleanup();
  return { result, store };
}

if (process.argv[1] === import.meta.filename) await main();
