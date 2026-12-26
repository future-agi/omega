/**
 * A background task is given the messages of the chat when it begins, and sends them to its model until it ends. So a chat is
 * deleted only when no task works with its messages any more. The person is told of it first, because the work is lost then. A
 * task of another window cannot be stopped from here: it stays, and so does the chat.
 */
import type { ChatBackgroundTask } from "./background-tasks.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";

export type TaskAtWork = Pick<
  ChatBackgroundTask,
  | "id"
  | "task"
  | "status"
  | "carriedTurns"
  | "chat"
  | "continued"
  | "elsewhere"
  | "recoveryPatch"
  | "worktree"
  | "bestOf"
>;

/**
 * Whether the task works now with messages of the chat. One that an older version started does not say of which chat it is.
 * `isRun`: its run is not over, whatever its status says.
 */
export const worksWithMessagesOf = (task: TaskAtWork, sessionId: string, isRun = false): boolean =>
  (task.status === "running" || isRun || task.elsewhere === true) &&
  task.carriedTurns > 0 &&
  task.continued !== true &&
  (task.chat === undefined || task.chat === sessionId);

/** Marks the tasks that began in a chat before it was deleted. Answers whether there was a new one to mark. */
export function markTasksOfDeleted(
  tasks: readonly ChatBackgroundTask[],
  sessionId: string,
  deletedAt: string,
): boolean {
  const theirs = tasks.filter(
    ({ chat, chatDeleted, startedAt }) =>
      chatDeleted !== true &&
      (chat === undefined || chat === sessionId) &&
      Date.parse(startedAt) <= Date.parse(deletedAt),
  );
  for (const task of theirs) task.chatDeleted = true;
  return theirs.length > 0;
}

/** So much of what a task was asked stands in a line. */
const LONGEST = 80;

function named({ id, task, chat }: TaskAtWork): string {
  const words = sanitizeExternalTerminalText(task).replace(/\s+/gu, " ").trim();
  const shown = words.length > LONGEST ? `${words.slice(0, LONGEST)}…` : words;
  return `"${shown}" (${id})${chat === undefined ? ", maybe with those of another chat" : ""}`;
}

const lines = (...said: readonly string[]): string =>
  `\n${said.map((line) => `  ${line}\n`).join("")}`;
const names = (tasks: readonly TaskAtWork[]): readonly string[] =>
  tasks.map((task) => `  ${named(task)}`);

const work = (tasks: readonly TaskAtWork[]): string =>
  tasks.length === 1
    ? "1 background task still works with this chat's messages"
    : `${tasks.length} background tasks still work with this chat's messages`;
const inAnotherWindow = (tasks: readonly TaskAtWork[]): readonly TaskAtWork[] =>
  tasks.filter((task) => task.elsewhere === true);

/** Whether it changes files in a checkout of its own: that goes when it is stopped, and the changes are saved as a patch. */
const hasCheckout = ({ worktree, bestOf }: TaskAtWork): boolean =>
  worktree !== undefined || bestOf?.role === "group";

/** What becomes of the changes of the tasks when they are stopped. */
function keptOf(tasks: readonly TaskAtWork[]): string {
  const have = tasks.length === 1 ? "it has" : "they have";
  if (!tasks.some(hasCheckout)) return `files ${have} changed stay`;
  if (tasks.length === 1) return "what it has changed is saved as a patch";
  return tasks.every(hasCheckout)
    ? "what they have changed is saved as patches"
    : "what they have changed stays, some of it as a patch";
}

/** Said before anything is stopped. `isConfirmed`: `/delete confirm` was typed already. `goToo`: goal-and-side-notes.ts. */
function wordsBefore(tasks: readonly TaskAtWork[], isConfirmed: boolean, goToo?: string): string {
  const them = tasks.length === 1 ? "it" : "them";
  return lines(
    `${isConfirmed ? "Not deleted yet: " : ""}${work(tasks)}.`,
    ...names(tasks),
    `Deleting stops ${them}; ${keptOf(tasks)}. To keep the work, let ${them} end first.`,
    ...(goToo === undefined ? [] : [goToo]),
    `/delete confirm${isConfirmed ? " again" : ""} stops ${them} and deletes the chat.`,
  );
}

/** They cannot be stopped from here. */
function waitForOtherWindow(tasks: readonly TaskAtWork[], isConfirmed: boolean): string {
  const them = tasks.length === 1 ? "it" : "them";
  return lines(
    `${isConfirmed ? "Not deleted: " : ""}${work(tasks)} in another window.`,
    ...names(tasks),
    `Stop ${them} there with /tasks, let ${them} end, or close that window, then type /delete confirm${isConfirmed ? " again. Nothing was deleted" : ""}.`,
  );
}

const notStopped = (tasks: readonly TaskAtWork[]): string =>
  lines(
    `Not deleted: ${work(tasks)}, and could not be stopped.`,
    ...names(tasks),
    "Nothing was deleted. /delete confirm tries again.",
  );

export interface DeletionWithTasks {
  /** The tasks that work now with messages of the chat. */
  readonly look: () => Promise<readonly TaskAtWork[]>;
  readonly sessionId: string;
  /** For a script: it is not asked, and hears of the tasks in the receipt. */
  readonly json: boolean;
  /** The tasks that the person has been told of in this chat. */
  readonly told: Set<string>;
  /** What goes with the chat, for the question. */
  readonly goToo?: string | undefined;
  readonly stop: (tasks: readonly TaskAtWork[]) => Promise<StoppedTasks>;
}

export interface StoppedTasks {
  /** Those that have not ended after some seconds. */
  readonly left: readonly TaskAtWork[];
  /** By the id of a task: its files that git ignores went with its checkout. */
  readonly notSaved: ReadonlyMap<string, string>;
}

/** One that was stopped, for the receipt. */
export interface StoppedTask {
  readonly task: TaskAtWork;
  readonly hadCheckout: boolean;
  readonly notSaved?: string | undefined;
}

/** What `/delete` alone says while such tasks work, or a goal or side notes would go with the chat. */
export function askBeforeDeletion({
  tasks,
  told,
  goToo,
}: {
  readonly tasks: readonly TaskAtWork[];
  readonly told: Set<string>;
  readonly goToo?: string | undefined;
}): string {
  if (tasks.length === 0)
    return lines(
      `This deletes all messages of this chat.${goToo === undefined ? "" : ` ${goToo}`}`,
      "/delete confirm deletes them.",
    );
  const elsewhere = inAnotherWindow(tasks);
  if (elsewhere.length > 0) return waitForOtherWindow(elsewhere, false);
  for (const { id } of tasks) told.add(id);
  return wordsBefore(tasks, false, goToo);
}

/** Stops the tasks for `/delete confirm`. With `instead` the chat stays, and says that. */
export async function stopTasksForDeletion({
  look,
  sessionId,
  json,
  told,
  goToo,
  stop,
}: DeletionWithTasks): Promise<{
  readonly stopped: readonly StoppedTask[];
  readonly instead?: string;
}> {
  const stay = (
    left: readonly TaskAtWork[],
    text: string,
    stopped: readonly StoppedTask[] = [],
  ) => ({
    stopped,
    instead: json
      ? `${JSON.stringify({ delete: { ok: false, transcriptCleared: false, backgroundTasksAtWork: left.map(({ id }) => id), ...(stopped.length > 0 ? { backgroundTasksStopped: stopped.map(({ task }) => task.id) } : {}), removedMessages: 0, sessionId, memoryPreserved: true } })}\n`
      : text,
  });
  const ask = (tasks: readonly TaskAtWork[]): string => {
    for (const { id } of tasks) told.add(id);
    return wordsBefore(tasks, true, goToo);
  };
  const tasks = await look();
  if (tasks.length === 0) return { stopped: [] };
  const elsewhere = inAnotherWindow(tasks);
  if (elsewhere.length > 0) return stay(elsewhere, waitForOtherWindow(elsewhere, true));
  if (!json && tasks.some(({ id }) => !told.has(id))) return stay(tasks, ask(tasks));
  const withCheckout = tasks.filter(hasCheckout);
  const { left, notSaved } = await stop(tasks);
  if (left.length > 0) return stay(left, notStopped(left));
  const stopped = tasks.map((task) => ({
    task,
    hadCheckout: withCheckout.includes(task),
    notSaved: notSaved.get(task.id),
  }));
  // An answer that is under way can have started one while these came to their end.
  const began = await look();
  if (began.length === 0) return { stopped };
  return stay(began, `${ask(began)}${stoppedLines(stopped).join("\n")}\n`, stopped);
}

function whereItsWorkIs({ task, hadCheckout, notSaved }: StoppedTask): readonly string[] {
  const { id, bestOf, recoveryPatch, worktree } = task;
  if (bestOf?.role === "group") return [`  /task ${id} shows where the files of its attempts are.`];
  if (!hadCheckout) return [];
  return [
    ...(recoveryPatch === undefined || recoveryPatch.files === 0
      ? []
      : [
          `  The changes of ${id} are saved in ${recoveryPatch.path} (to take them: git apply <patch>).`,
        ]),
    ...(worktree === undefined ? [] : [`  The files of ${id} are in ${worktree.path}.`]),
    ...(notSaved === undefined
      ? []
      : [`  Not saved: ${notSaved} (ignored by git, removed with the checkout of ${id}).`]),
  ];
}

/** What the receipt says about the tasks that were stopped. */
export function stoppedLines(stopped: readonly StoppedTask[]): readonly string[] {
  if (stopped.length === 0) return [];
  const inFolder = stopped.filter(({ hadCheckout }) => !hadCheckout);
  const theirs =
    inFolder.length === 0
      ? ""
      : ` Files ${stopped.length === 1 ? "it has" : `${inFolder.map(({ task }) => task.id).join(", ")} ${inFolder.length === 1 ? "has" : "have"}`} changed stay.`;
  return [
    `  Stopped for it: ${stopped.map(({ task }) => named(task)).join(", ")}.${theirs}`,
    ...stopped.flatMap(whereItsWorkIs),
  ];
}
