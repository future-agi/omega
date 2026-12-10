// Options example: TaskLifecycleRunnerOptions. createTaskLifecycleRunner runs organ hooks at the
// lifecycle points they select: runId, hooks, onEvent and now.
import {
  ORGAN_HOOK_CONTRACT_VERSION,
  createTaskLifecycleRunner,
  type OrganHook,
  type TaskLifecycleInvocation
} from "@omega/core";

const node = {
  id: "n1", goal: "2+3", depth: 0, status: "solving", attempts: 1, childIds: []
} as const;
const verdict: TaskLifecycleInvocation = {
  point: "verdict",
  node,
  tree: { id: "sum-tree", rootNodeId: "n1", nodes: [node] },
  certificate: { verdict: "pass", evidence: "2+3=5", certificateKind: "execute" }
};

export async function main() {
  const seen: string[] = [];
  const hooks: OrganHook[] = [
    { version: ORGAN_HOOK_CONTRACT_VERSION, id: "audit", mode: "observe", points: ["verdict"],
      producer: { id: "audit", lineage: [] },
      invoke: (ctx) => { seen.push(`${ctx.runId} ${ctx.point} ${ctx.node.goal}`); } },
    { version: ORGAN_HOOK_CONTRACT_VERSION, id: "reviewer", mode: "gate", points: ["verdict"],
      producer: { id: "reviewer", lineage: ["review"] },
      budget: { deadlineAt: 1_000 }, // (1)
      invoke: () => ({ effects: [{ kind: "gate", decision: "allow", evidence: "sum checked" }] }) }
  ];
  let clock = 0;
  const events: string[] = [];
  const runner = createTaskLifecycleRunner({
    runId: "sum-run-1", // (2)
    hooks, // (3)
    onEvent: (event) => {
      events.push(`${event.sequence} ${event.organId} ${event.kind} ${event.durationMs}ms`);
      throw new Error("audit sink is down"); // (4)
    },
    now: () => (clock += 250) // (5)
  });
  const first = await runner.invoke(verdict);
  const second = await runner.invoke(verdict);

  const refused = (list: OrganHook[]) => {
    try {
      createTaskLifecycleRunner({ runId: "x", hooks: list });
      return "created";
    } catch (error) {
      return (error as Error).message; // (6)
    }
  };
  return {
    seen,
    first: first.allowed,
    second: { allowed: second.allowed, evidence: second.evidence },
    events,
    recorded: runner.events.length,
    duplicate: refused([hooks[0]!, hooks[0]!]),
    gateTooEarly: refused([{ ...hooks[1]!, points: ["pre-solve"] } as OrganHook])
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
