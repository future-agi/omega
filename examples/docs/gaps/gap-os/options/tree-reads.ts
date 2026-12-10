// The process table's read calls, snapshots and preemption: children, descendants, roots and
// orphans; which reads refuse a parent cycle; where a snapshot comes from; and a preempted pause
// that survives a reboot of a durable kernel.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentProcessError,
  createAgentProcessKernel,
  getAgentProcessTree,
  listAgentProcessChildren,
  listAgentProcessDescendants,
  listAgentProcessRoots,
  loadProcessKernel,
  preemptProcess,
  restoreAgentProcessKernel,
  summarizeAgentProcess,
  type AgentProcessRecord
} from "@omega/core";

const ids = (records: readonly AgentProcessRecord[]) => records.map((r) => r.ref.id).join(", ");
const codeOf = (call: () => unknown) => {
  try {
    call();
    return "none";
  } catch (error) {
    return (error as AgentProcessError).code;
  }
};

export async function main() {
  const kernel = createAgentProcessKernel({ now: () => Date.parse("2026-09-27T09:00:00Z") });
  const team: [id: string, parent?: string][] = [
    ["lead"], ["research", "lead"], ["writer", "lead"], ["fetch", "research"],
    ["stray", "ghost"] // (1)
  ];
  for (const [id, parentProcessId] of team) {
    kernel.spawn({ id, identity: { role: id }, ...(parentProcessId ? { parentProcessId } : {}) });
    kernel.start(id);
  }
  console.log(`children of lead: ${ids(listAgentProcessChildren(kernel, "lead"))}`);
  console.log(`descendants of lead: ${ids(listAgentProcessDescendants(kernel, "lead"))}`);
  kernel.kill("research", { reason: "off topic" });
  console.log(`roots: ${ids(listAgentProcessRoots(kernel))}`); // (2)
  console.log(`orphans: ${ids(kernel.listOrphans())}`);

  const snapshot = kernel.snapshotKernel(); // (3)
  const restored = restoreAgentProcessKernel(JSON.parse(JSON.stringify(snapshot)));
  console.log(`snapshot v${snapshot.version}: ${restored.listProcesses().length} processes`);
  const { status, events } = summarizeAgentProcess(restored.getProcess("research")!);
  console.log(`research after restore: ${status}, ${events} events`);

  kernel.spawn({ id: "a", identity: { role: "a" }, parentProcessId: "b" });
  kernel.spawn({ id: "b", identity: { role: "b" }, parentProcessId: "a" });
  const cycle = codeOf(() => getAgentProcessTree(kernel, "a")); // (4)
  const children = ids(listAgentProcessChildren(kernel, "a"));
  console.log(`cycle a<->b: tree ${cycle}, children of a: ${children}`);

  const dir = await mkdtemp(join(tmpdir(), "omega-preempt-"));
  try {
    const durable = loadProcessKernel({ snapshotPath: join(dir, "processes.json") });
    durable.spawn({ id: "batch", identity: { role: "batch" } });
    durable.start("batch");
    durable.preempt("batch", "a critical job needs the slot"); // (5)
    const again = codeOf(() => preemptProcess(durable, "batch", "twice"));
    const rebooted = loadProcessKernel({ snapshotPath: join(dir, "processes.json") });
    const { status: after } = rebooted.getProcess("batch")!;
    const paused = rebooted.getEvents("batch").at(-1)!;
    console.log(`after reboot: ${after} ${JSON.stringify(paused.metadata)}`);
    console.log(`preempt a paused process: ${again}; resume: ${rebooted.resume("batch").status}`);
    return { kernel, snapshot, restored, rebooted, again };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
