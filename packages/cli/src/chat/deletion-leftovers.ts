/** What no form of deleting a session removes and what is really on disk, so that a receipt never reads as if nothing were left. */
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { ownField } from "../own-fields.js";
import { tuiComposerDraftFilePath } from "./tui/composer-draft-store.js";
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
  return [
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
      .map((name) => tuiComposerDraftFilePath(name, env))
      .filter(hasText)
      .map(
        (file) =>
          `an unsent message of a session of this name, maybe of another chat (delete ${shownPath(file)})`,
      ),
  ];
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
