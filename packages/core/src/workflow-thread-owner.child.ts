// One call of an order's thread, in a process of its own: `node --import tsx <this file> <runs.sqlite> <effects folder>`.
// HANG_IN names a step that never returns, EXIT_IN one that calls process.exit(), DURABILITY sets when checkpoints are saved. Prints one JSON line about how
// the call ended.
import { createOmega } from "./framework.js";
import { SqliteWorkflowRunStore } from "./sqlite.js";
import { noteEffect, orderGraph } from "./workflow-thread-owner.fixture.js";
import {
  createWorkflowCheckpointer,
  type WorkflowCheckpointDurability,
} from "./workflow-thread-checkpointer.js";

const [, , db, effects] = process.argv as [string, string, string, string];
const store = await SqliteWorkflowRunStore.open(db);
const durability = (process.env.DURABILITY ?? "sync") as WorkflowCheckpointDurability;
const graph = orderGraph(async (name) => {
  noteEffect(effects, name);
  if (process.env.EXIT_IN === name) process.exit(1);
  if (process.env.HANG_IN === name) await new Promise((resolve) => setTimeout(resolve, 2 ** 30));
});
let ended: string;
try {
  ended = (
    await createOmega().runWorkflow(
      graph,
      { id: "o1" },
      { threadId: "order-1", checkpointer: createWorkflowCheckpointer({ store, durability }) },
    )
  ).status;
} catch (error) {
  ended = `${(error as Error).name}: ${(error as Error).message}`;
}
console.log(JSON.stringify(ended));
process.exit(0);
