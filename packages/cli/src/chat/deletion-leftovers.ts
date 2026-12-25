/** What no form of deleting a session removes and what is really on disk, so that a receipt never reads as if nothing were left. */
import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { ownField } from "../own-fields.js";
import { hasSavedDraft, tuiComposerDraftFilePath } from "./tui/composer-draft-store.js";
import { hasUploads, uploadLibraryRoot } from "./browser-upload-attachments.js";
import { defaultTrajectDbStorePath } from "./trajectdb-bridge.js";

export interface DeletionLeftoversInput {
  readonly workspaceRoot: string;
  readonly env: NodeJS.ProcessEnv;
  readonly userId?: string;
  /** The memory file, when this deletion leaves the memories: they hold the turns of the chat. */
  readonly memoryFile?: string;
  /** The names of the deleted sessions: before a session is open, its unsent message is kept under its name alone. */
  readonly sessionNames?: readonly string[];
  /** The recorded runs of the deleted sessions are erased from the files here, and the receipt says how many. */
  readonly runsErased?: boolean;
  /** The other folders of this project's state that hold a deleted chat too ({@link foldersWithChat}). */
  readonly chatCopies?: readonly string[];
  /** The folder with one file for each saved chat. A file there or beside it that cannot be read can hold words of a deleted one. */
  readonly recordsDir?: string | undefined;
  /** Where this chat records its runs, when it knows. */
  readonly runs?: { readonly storePath: string; readonly url?: string };
}

/** Each kind that is there, in words, with its place. Empty when there is none. */
export function deletionLeftovers(input: DeletionLeftoversInput): readonly string[] {
  const { workspaceRoot, env } = input;
  const url = input.runs === undefined ? undefined : ownField(input.runs, "url");
  const runs = (
    input.runsErased === true
      ? []
      : [input.runs?.storePath ?? defaultTrajectDbStorePath(env, ownField(input, "userId"))]
  )
    .filter(hasText)
    .map(shownPath);
  if (url !== undefined) runs.push(url);
  const copies = (input.chatCopies ?? []).map(shownPath);
  const unread = unreadableChatFiles(input.recordsDir).map(shownPath);
  return [
    ...(copies.length > 0
      ? [
          `a copy of ${(input.sessionNames?.length ?? 1) > 1 ? "deleted chats" : "the chat"} in ${copies.join(", ")} (omega memory erase --sessions <session> --transcripts, run in this project, removes one)`,
        ]
      : []),
    ...(unread.length > 0
      ? [
          `what is in ${unread.slice(0, 3).join(", ")}${unread.length > 3 ? ` and ${unread.length - 3} more files` : ""}, which cannot be read (check who may read ${unread.length === 1 ? "it" : "them"}, then run omega memory erase --sessions <session> --transcripts in this project)`,
        ]
      : []),
    ...(runs.length > 0
      ? [
          `recorded runs, prompts included (/trajectdb, ${runs.join(", ")}; delete their lines there)`,
        ]
      : []),
    ...(hasPlans(path.join(workspaceRoot, ".omega", "plans"))
      ? ["saved plans (.omega/plans; delete the files there)"]
      : []),
    ...(hasUploads(uploadLibraryRoot(workspaceRoot))
      ? ["uploaded files (.omega/artifacts; /artifacts delete <name> removes one)"]
      : []),
    ...(input.memoryFile !== undefined && hasText(input.memoryFile)
      ? [
          `project memory, with the chat turns it keeps (${shownPath(input.memoryFile)}; omega memory delete <id> --erase --store <that file> removes one)`,
        ]
      : []),
    ...(input.sessionNames ?? [])
      .filter((name) => hasSavedDraft(name, env))
      .map((name) => tuiComposerDraftFilePath(name, env))
      .map(
        (file) =>
          `an unsent message of a session of this name, maybe of another chat (delete ${shownPath(file)})`,
      ),
  ];
}

/** The files of the saved chats that are there and cannot be read: the chats, their lists, and the one file of an older release. */
function unreadableChatFiles(recordsDir: string | undefined): readonly string[] {
  if (recordsDir === undefined) return [];
  const root = path.dirname(recordsDir);
  const isReadable = (file: string): boolean => {
    try {
      accessSync(file, constants.R_OK);
      return true;
    } catch (error) {
      return isMissing(error);
    }
  };
  const inside = [root, recordsDir].flatMap((folder) => {
    try {
      return readdirSync(folder, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map(({ name }) => path.join(folder, name));
    } catch (error) {
      return isMissing(error) ? [] : [folder];
    }
  });
  return [path.join(path.dirname(root), `${path.basename(root, ".v2")}.json`), ...inside].filter(
    (file) => !isReadable(file),
  );
}

/** `  Still there: …`, or no line. */
export function stillThereLines(leftovers: readonly string[]): readonly string[] {
  return leftovers.length === 0 ? [] : [`  Still there: ${leftovers.join(", and ")}.`];
}

/** A path on the screen, with the home directory as `~`. */
export function shownPath(file: string): string {
  const home = homedir();
  return home.length > 1 && file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
}

/** A place that cannot be looked at counts as there. */
function hasText(file: string): boolean {
  try {
    return statSync(file).size > 0;
  } catch (error) {
    return !isMissing(error);
  }
}

function hasPlans(folder: string): boolean {
  try {
    return readdirSync(folder).length > 0;
  } catch (error) {
    return !isMissing(error);
  }
}

function isMissing(error: unknown): boolean {
  return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
}
