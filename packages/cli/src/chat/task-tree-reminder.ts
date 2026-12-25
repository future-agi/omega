/**
 * What Omega answers in the model's place when the model starts or drives the same task tree a second time in one turn
 * (workflow-organism-entry-provider.ts). It is meant for the model. It is never an answer that a person has to see.
 */
export const DUPLICATE_RUN_TASK_TREE_MESSAGE =
  "run_task_tree already started for this turn; continue from the existing task-tree receipt instead of re-running the initial tree.";
export const DUPLICATE_DRIVE_TASK_TREE_MESSAGE =
  "drive_task_tree already continued the latest task-tree receipt for this turn; inspect the receipt before driving again.";

export const isTaskTreeReminder = (answer: string): boolean =>
  [DUPLICATE_RUN_TASK_TREE_MESSAGE, DUPLICATE_DRIVE_TASK_TREE_MESSAGE].includes(answer.trim());
