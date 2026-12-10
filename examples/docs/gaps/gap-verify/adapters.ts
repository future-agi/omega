// Verification options, the tree adapters: a node solved by a whole society (no model: the members
// are a function), how a decomposer's reply is parsed and bounded, and what an agent solver adds to
// a node's input.
import {
  collaborationDigest,
  createMockDecompositionProvider,
  parseDecompositionReply,
  runVerifiedTaskTree,
  subSocietyNodeSolver,
  type TaskNode
} from "@omega/core";

export async function main() {
  const lines: string[] = [];
  const solve = subSocietyNodeSolver({ // (1)
    candidatesFor: () => [
      { id: "ana", name: "Ana", capabilities: "writes release notes" },
      { id: "cy", name: "Cy", capabilities: "reviews release notes" }
    ],
    runtimeOptions: {
      roles: [{ name: "writer", description: "writes release notes", required: true }],
      decompositionProvider: createMockDecompositionProvider([
        { id: "notes", objective: "Write the notes", role: "explore", dependsOn: [],
          successCriterion: "notes" }
      ]),
      workerExecutor: async ({ assignee }) => `${assignee}: 2.4 adds offline mode`,
      maxPeerRounds: 0
    }
  });
  const tree = await runVerifiedTaskTree("Write the 2.4 release notes", {
    solve,
    certify: async (node) => { // (2)
      const { artifact, status } = node.output as { artifact: string; status: string };
      const ok = status === "completed" && artifact.includes("offline mode");
      return { verdict: ok ? "pass" : "fail", evidence: status, certificateKind: "execute" };
    },
    decompose: async () => ({ subgoals: [] })
  });
  const output = tree.root.output as { artifact: string; status: string };
  const keys = Object.keys(output).join(", ");
  lines.push(`society node: ${tree.root.status}; deliverable keys ${keys}`);

  const reply = "Here:\n```json\n" + JSON.stringify([
    { goal: "Draft" }, "Review", { goal: "" }, { goal: "Publish" }, { goal: "Announce" }
  ]) + "\n```";
  const split = parseDecompositionReply(reply, 3); // (3)
  lines.push(`decomposer: ${split.subgoals.map((s) => s.goal).join(", ")}; ` +
    `unparseable gives ${parseDecompositionReply("no idea", 3).subgoals.length}`);

  const sibling = (goal: string, status: TaskNode["status"], output?: string): TaskNode =>
    ({ id: goal, goal, depth: 1, status, attempts: 1, childIds: [], ...(output && { output }) });
  const digest = collaborationDigest([ // (4)
    sibling("Draft", "verified", "draft v1"), sibling("Review", "abandoned", "nits")
  ]);
  lines.push(`digest: ${digest.trim().split("\n").join(" | ")}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
