/**
 * A model sometimes starts or drives the same task tree a second time in one turn. The team is not started again
 * (workflow-organism-entry-provider.ts). The model is asked once more, with one of these lines behind the team's result.
 */
export const DUPLICATE_RUN_TASK_TREE_MESSAGE =
  "run_task_tree already ran in this turn, and its result stands above. It is not started again. Answer from that result, or use another tool.";
export const DUPLICATE_DRIVE_TASK_TREE_MESSAGE =
  "drive_task_tree already continued the task tree in this turn, and its result stands above. It is not driven again. Answer from that result, or use another tool.";
/** For the person, when the model has nothing to say to that either. What the team found follows, when there is any. */
export const TEAM_FOUND = "The model gave no answer of its own. This is what the team found:";
export const TEAM_WITHOUT_ANSWER =
  "The team has done its work, but the model gave no answer. Please ask again.";

/** None of these is an answer of the model that a check could have refused (refused-answer.ts). */
export const isTaskTreeReminder = (answer: string): boolean =>
  [
    DUPLICATE_RUN_TASK_TREE_MESSAGE,
    DUPLICATE_DRIVE_TASK_TREE_MESSAGE,
    TEAM_WITHOUT_ANSWER,
  ].includes(answer.trim());
