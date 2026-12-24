/**
 * The scheduled tasks `omega memory erase --user <id> --transcripts` erases: the rows a chat with that `--user` wrote, which hold the text the user
 * asked to run. Rows of other users, and rows that name no user, stay.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { ownField } from "../own-fields.js";
import { chatsLeadOutside } from "../project-data-gate.js";
import type { ScheduledTask } from "./scheduler.js";
import { FileScheduledTaskStore, resolveScheduledTaskStorePath } from "./scheduler-store.js";
/** A file of scheduled tasks that cannot be read, so whose tasks it holds is not known. */
export class ScheduledTaskFileError extends Error {
  constructor(
    readonly file: string,
    readonly code: string,
  ) {
    super(`${path.basename(file)} cannot be read (${code})`);
  }
}
export interface UserScheduledTasks {
  readonly count: number;
  /**
   * The user's tasks in a file that a link which came with a project nobody has trusted leads out of it. They are not in `count`, and an erase keeps them: they belong to the
   * project the file lies in. `count` is undefined when the file cannot be read.
   */
  readonly left: { readonly file: string; readonly count: number | undefined } | undefined;
  /** Erase them from the files as they are now. A file that cannot be changed is in `failed`. */
  erase(): {
    readonly count: number;
    readonly failed: readonly { readonly file: string; readonly code: string }[];
  };
}
const codeOf = (error: unknown): string => {
  const code = error instanceof Error ? ownField(error, "code") : undefined;
  return typeof code === "string" ? code : "in use";
};
/** The two files a task of this project can be in: that of the folder the command runs in, and the one beside the memory store. */
function taskFiles(options: {
  readonly memoryStorePath: string | readonly string[];
  readonly workspaceRoot: string;
}): string[] {
  const here = path.resolve(resolveScheduledTaskStorePath(options.workspaceRoot));
  return [
    ...new Set([
      here,
      ...[options.memoryStorePath]
        .flat()
        .map((store) => path.join(path.dirname(path.resolve(store)), path.basename(here))),
    ]),
  ];
}
/** The tasks that name `userId`. Changes nothing. Throws a {@link ScheduledTaskFileError} for a file that cannot be read: it may hold some. */
export function findUserScheduledTasks(
  userId: string,
  options: { readonly memoryStorePath: string | readonly string[]; readonly workspaceRoot: string },
): UserScheduledTasks {
  /** A row is as it was read from the file, so it may be anything. */
  const isOfUser = (task: ScheduledTask | null): boolean =>
    typeof task === "object" && task !== null && ownField(task, "userId") === userId;
  const all = taskFiles(options);
  const files = all.filter((file) => !chatsLeadOutside([file], process.env));
  return {
    left: leftIn(
      all.filter((file) => !files.includes(file)),
      isOfUser,
    ),
    count: files.reduce((sum, file) => sum + tasksIn(file).filter(isOfUser).length, 0),
    erase() {
      let count = 0;
      const failed: { file: string; code: string }[] = [];
      for (const file of files) {
        if (!existsSync(file)) continue;
        let gone = 0;
        try {
          // The file itself, also when `file` is a link: a write would put a new file in the place of the link and leave the tasks.
          new FileScheduledTaskStore(realpathSync(file)).change((held) => {
            const kept = held?.filter((task) => !isOfUser(task));
            gone = (held?.length ?? 0) - (kept?.length ?? 0);
            return gone > 0 ? kept : undefined;
          });
          count += gone;
        } catch (error) {
          failed.push({ file, code: codeOf(error) });
        }
      }
      return { count, failed };
    },
  };
}
/** How many tasks the two files hold, of whichever user. */
export function countScheduledTasks(options: {
  readonly memoryStorePath: string | readonly string[];
  readonly workspaceRoot: string;
}): number {
  return taskFiles(options).reduce((sum, file) => sum + tasksIn(file).length, 0);
}
function tasksIn(file: string): readonly ScheduledTask[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new ScheduledTaskFileError(file, codeOf(error));
  }
  let held: unknown;
  try {
    held = JSON.parse(text);
  } catch {
    throw new ScheduledTaskFileError(file, "not valid JSON");
  }
  return Array.isArray(held) ? (held as ScheduledTask[]) : [];
}
/** The first of `files` that holds a task of the user, or may hold one. */
function leftIn(
  files: readonly string[],
  isOfUser: (task: ScheduledTask | null) => boolean,
): UserScheduledTasks["left"] {
  for (const file of files) {
    try {
      const count = tasksIn(file).filter(isOfUser).length;
      if (count > 0) return { file, count };
    } catch {
      return { file, count: undefined };
    }
  }
  return undefined;
}
