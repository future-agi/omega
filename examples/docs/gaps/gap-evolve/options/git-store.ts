// Options of createGitBranchStore: whether a trait needs a verify command, and how long a verify
// command may run. Each case forks one child branch off main with three traits.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGitBranchStore,
  type CapabilityArtifact,
  type GitBranchStoreOptions
} from "@omega/core";

const TRAITS: Record<string, CapabilityArtifact> = {
  retry: { files: [{ path: "retry.txt", content: "3" }], verifyCommand: "grep -q 3 retry.txt" },
  note: { files: [{ path: "note.txt", content: "be brief" }] }, // (1)
  slow: { files: [{ path: "slow.txt", content: "ok" }], verifyCommand: "sleep 1" } // (2)
};

export async function main() {
  const lines: string[] = [];
  const cases: Record<string, Partial<GitBranchStoreOptions>> = {
    "defaults": {},
    "requireVerify false": { requireVerify: false },
    "runTimeoutMs 300": { runTimeoutMs: 300 }
  };
  for (const [label, options] of Object.entries(cases)) {
    const root = mkdtempSync(join(tmpdir(), "store-"));
    const repoDir = join(root, "repo");
    execFileSync("git", ["init", "-q", "-b", "main", repoDir]);
    writeFileSync(join(repoDir, "agent.json"), "{}\n");
    execFileSync("git", ["-C", repoDir, "-c", "user.name=you", "-c", "user.email=you@example.com",
      "commit", "-q", "--allow-empty", "-m", "seed"]);
    const store = createGitBranchStore({
      repoDir,
      worktreeRoot: join(root, "trees"),
      resolveCapability: { resolve: (id) => TRAITS[id] },
      ...options
    });
    const parent = { id: "main", agentType: "desk", branchRef: "main", genome: [], generation: 0 };
    const branch = await store.fork(parent, "child", ["retry", "note", "slow"]);
    const tree = execFileSync("git", ["-C", repoDir, "ls-tree", "--name-only", branch]);
    const committed = String(tree).trim().split("\n").join(", ");
    const dropped = store.dropped.get(branch)!.join(", ") || "none";
    lines.push(`${label.padEnd(20)} committed ${committed}; dropped ${dropped}`);
    store.cleanup();
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
