// VerifiedTaskTreeOptions: solve, certify, decompose and compose. A goal is a sum such as "2+3+4".
// The solver can only guess a whole sum, so the tree splits it into terms, verifies each term, adds
// them up and certifies the total.
import { runVerifiedTaskTree, type TaskNode, type VerifiedTaskTreeOptions } from "@omega/core";

const terms = (goal: string) => goal.split("+").map((term) => Number(term.trim()));
const total = (goal: string) => terms(goal).reduce((sum, value) => sum + value, 0);

type Ports = Pick<VerifiedTaskTreeOptions, "solve" | "certify" | "decompose" | "compose">;

export function sumPorts(): Ports {
  return {
    solve: async (node) => { // (1)
      const [first, ...rest] = terms(node.goal);
      return { output: rest.length === 0 ? first! : (rest.length + 1) * first! };
    },
    certify: async (node) => { // (2)
      const expected = total(node.goal);
      return {
        verdict: node.output === expected ? "pass" : "fail",
        evidence: `${node.goal} = ${expected}, got ${String(node.output)}`,
        certificateKind: "execute"
      };
    },
    decompose: async (node) => ({ // (3)
      subgoals: node.goal.split("+").map((goal) => ({ goal: goal.trim() }))
    }),
    compose: (_parent, children: readonly TaskNode[]) => // (4)
      children.reduce((sum, child) => sum + Number(child.output), 0)
  };
}

export async function main() {
  const events: string[] = [];
  const result = await runVerifiedTaskTree("2+3+4", {
    ...sumPorts(),
    onEvent: (event) =>
      events.push(`${event.kind} ${event.goal}${event.detail ? ` (${event.detail})` : ""}`)
  });
  return { verified: result.verified, output: result.root.output, events };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
