// RunSocietyTreeOptions: traceSink, journal, onEvent, onNodeDiagnostic, beforeNode, afterNode,
// beforeMemberTask and afterMemberTask. Every place a tree reports what it does, on one small run.
import { runSocietyTree, type SocietyTreeEventKind } from "@omega/core";
import { charter } from "../charter.ts";
import { base, CANDIDATES } from "../crew.ts";

export async function main() {
  const sink: { kind: SocietyTreeEventKind; nodeId: string }[] = []; // (1)
  const journal: number[] = [];
  const live: string[] = [];
  const diagnostics: string[] = [];
  const hooks: string[] = [];
  await runSocietyTree(charter("Choose a database", 1), CANDIDATES, { societyId: "db-choice" }, {
    runtimeOptions: base(),
    runId: "db-run",
    traceSink: sink,
    journal: { append: (event) => journal.push(event.sequence) }, // (2)
    onEvent: (event) => live.push(`${event.sequence} ${event.kind}`),
    onNodeDiagnostic: (seen) =>
      diagnostics.push(`${seen.nodeId} ${seen.phase} ${seen.outcome ?? ""}`.trim()),
    beforeNode: async (node) => { hooks.push(`node ${node.nodeId} depth ${node.depth}`); }, // (3)
    afterNode: async (node) => { hooks.push(`node ${node.nodeId} ${node.outcome}`); },
    beforeMemberTask: async (task) => { hooks.push(`task ${task.taskId} ${task.assignee}`); },
    afterMemberTask: async (task) => { hooks.push(`task ${task.taskId} ${task.outcome}`); }
  });

  let refused = "";
  try {
    await runSocietyTree(charter("Choose a database", 1), CANDIDATES, { societyId: "db-choice" }, {
      runtimeOptions: base(),
      journal: { append: () => { throw new Error("journal disk full"); } } // (4)
    });
  } catch (error) {
    refused = (error as Error).message;
  }
  return { sink: sink.map((event) => event.kind), journal, live, diagnostics, hooks, refused };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
