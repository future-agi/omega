import { accessSync, constants, lstatSync, mkdirSync, type Stats, statSync } from "node:fs";
import path from "node:path";
import { noteUnusableWorkspace } from "../own-memory-keys.js";
import { valueAfter } from "./utils.js";

/**
 * The resolved workspace used by chat, including an injected workspace in library callers. `--workspace=<dir>` is passed
 * over, as at the launch itself (chat-command/joined-flags.ts).
 */
export function chatLaunchWorkspaceRoot(args: readonly string[], workspace?: string): string {
  const typed = args.filter((token) => !token.startsWith("--workspace="));
  return path.resolve(workspace ?? valueAfter(typed, "--workspace") ?? process.cwd());
}

const REASONS: Readonly<Record<string, string>> = {
  EACCES: "permission denied",
  EPERM: "permission denied",
  EROFS: "the file system is read-only",
  ENOSPC: "no space left on the device",
  ENOENT: "the system can create no folder there",
  ELOOP: "its links lead in a circle",
  ENAMETOOLONG: "the name is too long",
  UNKNOWN: "the system gave no reason",
};

/** Why the system refused, in words. */
export function reason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
  return REASONS[code] ?? code;
}

/** What `read` says about a path; undefined when nothing is there, also below a file. */
function look(read: typeof statSync | typeof lstatSync, at: string): Stats | undefined {
  try {
    return read(at) as Stats;
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""))
      return undefined;
    throw error;
  }
}

/** What stands in the way of creating `root`: a file, or a link to nothing, where a folder of its path should be. */
function blockedBy(root: string): string | undefined {
  for (let at = root; ; at = path.dirname(at)) {
    if (look(lstatSync, at) !== undefined) {
      const found = look(statSync, at);
      if (found === undefined) return `${at} is a link to a folder that does not exist`;
      return found.isDirectory() ? undefined : `${at} is not a folder`;
    }
    if (path.dirname(at) === at) return undefined;
  }
}

/**
 * Creates the workspace a launch names when it does not exist, with its parents, as 1.x always did. Returns the line for
 * stderr that says so, so that a mistyped name is seen. A path that is no folder, or that cannot be created or opened,
 * is named with the cause: the chat goes on there and answers, as in 1.x, and never works in another folder instead.
 */
export function openChatWorkspace(args: readonly string[], workspace?: string): string | undefined {
  const root = chatLaunchWorkspaceRoot(args, workspace);
  const unusable = (cause: string) => {
    noteUnusableWorkspace(root); // so that no second line comes for the memory in it
    return `omega chat: the workspace ${root} cannot be used: ${cause}. Files, commands and the saved session do not work in this chat. Name a folder you can open with --workspace <dir>.\n`;
  };
  let step = "opened";
  try {
    // A folder that is there is left alone: on Windows, creating the root of a drive or a share fails though it exists.
    const found = look(statSync, root);
    if (found !== undefined) {
      if (!found.isDirectory()) return unusable("it is not a folder");
      accessSync(root, constants.X_OK);
      return undefined;
    }
    step = "created";
    const blocked = blockedBy(root);
    if (blocked !== undefined) return unusable(`it cannot be created, ${blocked}`);
    mkdirSync(root, { recursive: true });
    return `omega chat: the workspace folder did not exist and was created: ${root}\n`;
  } catch (error) {
    return unusable(`it cannot be ${step} (${reason(error)})`);
  }
}
