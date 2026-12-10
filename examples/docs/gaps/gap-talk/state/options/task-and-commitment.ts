// CreateAgentTaskInput and CreateAgentCommitmentInput: the fields the records example leaves out.
// The constructors fill ids and times, copy lists, keep only the sandbox fields a task carries, and
// check nothing: a budget or a deadline is a record, not a limit.
import { createAgentCommitment, createAgentTask } from "@omega/core";

export async function main() {
  const lead = { id: "lead", kind: "agent" as const };
  const worker = { id: "worker", kind: "subagent" as const };
  const parent = createAgentTask({
    from: lead, to: worker, objective: "Ship 2.4", status: "running"
  });
  const child = createAgentTask({
    id: "task-2.4-notes", // (1)
    parentTaskId: parent.id,
    from: lead, to: worker, objective: "Write the release notes", status: "proposed",
    allowedTools: ["read_file", "write_file"], // (2)
    sandbox: { mode: "local", network: "none", root: "./notes" }, // (3)
    deadline: "2026-10-02T17:00:00.000Z",
    approvalRequirements: ["write_file outside ./notes"],
    createdAt: "2026-09-27T09:00:00.000Z",
    metadata: { ticket: "REL-24" }
  });
  const commitment = createAgentCommitment({
    from: worker, statement: "Notes drafted by Thursday", status: "active", // (4)
    taskId: child.id, confidence: 0.8, dueAt: "2026-10-01T17:00:00.000Z",
    dependencies: [parent.id], metadata: { channel: "release" }
  });
  const late = createAgentTask({ // (5)
    from: lead, to: worker, objective: "Late task", status: "accepted",
    deadline: "2020-01-01T00:00:00.000Z", budget: { maxModelCalls: -5 }
  });
  return { parent, child, commitment, late };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
