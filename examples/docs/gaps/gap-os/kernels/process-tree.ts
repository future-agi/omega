// A process tree under budget: a lead spawns three workers in the process table, one worker spends
// past its budget and is killed, the lead stops the whole tree, and a new kernel booted from the
// SQLite snapshot shows the same tree with the same statuses and spend.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentProcessKernelSqliteSnapshotStore,
  getAgentProcessTree,
  listAgentProcessDescendants,
  loadProcessKernel,
  requestStopAgentProcessTree,
  type AgentProcessKernelSnapshotStore,
  type AgentProcessTreeNode
} from "@omega/core";

export function renderTree(node: AgentProcessTreeNode, depth = 0): string[] {
  const { record } = node;
  const line = `${"  ".repeat(depth)}${record.ref.id} (${record.identity.role}) ` +
    `${record.status}, $${record.spend.costUsd.toFixed(2)}`;
  return [line, ...node.children.flatMap((child) => renderTree(child, depth + 1))];
}

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-processes-"));
  const opened: AgentProcessKernelSnapshotStore[] = [];
  const open = () => {
    const databasePath = join(dir, "processes.sqlite");
    const store = createAgentProcessKernelSqliteSnapshotStore({ databasePath });
    opened.push(store);
    return store;
  };
  const now = () => Date.parse("2026-09-27T09:00:00Z");
  try {
    const kernel = loadProcessKernel({ snapshotStore: open(), now }); // (1)
    kernel.spawn({ id: "lead", identity: { role: "planner" }, budget: { maxCostUsd: 1 } });
    kernel.start("lead");
    const workers = { research: "researcher", draft: "writer", review: "reviewer" };
    for (const [id, role] of Object.entries(workers)) {
      kernel.spawn({
        id,
        identity: { role },
        parentProcessId: "lead", // (2)
        budget: { maxCostUsd: 0.25 },
        policy: { killOnBudgetExceeded: true } // (3)
      });
      kernel.start(id);
    }
    kernel.recordSpend("research", { costUsd: 0.1, tokens: 4_000 });
    kernel.recordSpend("review", { costUsd: 0.05, tokens: 1_500 });
    const draft = kernel.recordSpend("draft", { costUsd: 0.4, tokens: 16_000 }); // (4)
    const pressure = draft.events.find((event) => event.type === "pressure");
    console.log(`draft: ${draft.status} (${draft.endReasonCategory}): ${pressure?.reason}`);

    const cascade = requestStopAgentProcessTree(kernel, "lead", { reason: "a worker overspent" });
    const steps = cascade.map((step) => `${step.id} ${step.outcome}`);
    console.log(`stop request: ${steps.join(", ")}`); // (5)
    const tree = [...listAgentProcessDescendants(kernel, "lead"), kernel.getProcess("lead")!];
    for (const member of tree) {
      if (member.status === "stopping") kernel.stop(member.ref.id, { reason: "drained" });
    }
    const before = renderTree(getAgentProcessTree(kernel, "lead"));

    const rebooted = loadProcessKernel({ snapshotStore: open(), now }); // (6)
    const after = renderTree(getAgentProcessTree(rebooted, "lead"));
    console.log("tree after a reboot from SQLite:");
    for (const line of after) console.log(`  ${line}`);
    const same = JSON.stringify(before) === JSON.stringify(after);
    console.log(`same tree as before the reboot: ${same}`);
    return { draft, cascade, before, after, events: rebooted.getEvents("draft") };
  } finally {
    for (const store of opened) store.close?.();
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
