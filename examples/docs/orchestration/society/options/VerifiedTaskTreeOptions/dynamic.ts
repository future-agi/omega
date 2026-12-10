// VerifiedTaskTreeOptions: replan, reorganize and fanOut (TaskTreeFanOutOptions). Three ways the
// sum tree can change shape while it runs.
import { runVerifiedTaskTree, type VerifiedTaskTreeOptions } from "@omega/core";
import { sumPorts } from "./ports.ts";

const termsOf = (goal: string) => goal.split("+").map((term) => ({ goal: term }));

async function tree(options: Partial<VerifiedTaskTreeOptions>) {
  const events: string[] = [];
  const ports = sumPorts();
  const result = await runVerifiedTaskTree("2+3+4", {
    ...ports,
    decompose: async (node) => ({ // (1)
      subgoals: node.goal.split("+").map((goal) => ({
        goal: goal.trim(),
        independent: true,
        scope: [`term:${goal.trim()}`],
        resources: { units: 1 }
      }))
    }),
    onEvent: (event) => {
      if (!/^(fanout|decompose_decided|tree_add)/.test(event.kind) || event.nodeId !== "n1") return;
      events.push(`${event.kind}: ${event.detail}`);
    },
    ...options
  });
  return { verified: result.verified, rootAttempts: result.root.attempts, events };
}

export async function main() {
  const assigned: string[] = [];
  const replanned = await tree({
    replan: async ({ node, verdict }) => // (2)
      verdict === "fail" && node.depth === 0
        ? [{ op: "add", parentId: node.id, subgoals: termsOf(node.goal) }]
        : [],
    reorganize: ({ nodes, changed }) => { // (3)
      for (const node of nodes.filter((candidate) => changed.includes(candidate.id))) {
        node.assignee = `worker-${node.goal}`;
        assigned.push(node.assignee);
      }
    }
  });
  const start = Date.parse("2026-09-25T09:00:00.000Z");
  const always = () => ({ kind: "fan-out" as const }); // (4)
  return {
    replanned: { ...replanned, assigned },
    fanOut: await tree({ fanOut: { decide: () => ({ kind: "fan-out", reason: "3 terms" }) } }),
    fanOutOneAtATime: await tree({ fanOut: { decide: always, policy: { maxConcurrency: 1 } } }),
    fanOutNoBudget: await tree({ fanOut: { decide: always, availableResourceUnits: 1 } }),
    fanOutTooLate: await tree({
      fanOut: {
        decide: always,
        policy: { deadline: { at: start + 1_000, minRemainingMs: 5_000 } },
        now: () => start
      }
    })
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
