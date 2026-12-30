/** What the question before `file_delete` says when the path is a folder: more goes with it than one file. */
import path from "node:path";
import type { LocalSandbox } from "@omega/core";
import { ownField } from "../own-fields.js";

/** The person waits for the question while this looks. */
const LOOK_FOR_MS = 200;
const ENTRIES = 5_000;

/**
 * Whether the path is a folder of its own: `true`, `false` when it was seen to be something else (a file, or a link,
 * of which only the link goes), `undefined` when it cannot be seen in time or is not there.
 */
export async function folderOrNot(
  sandbox: Partial<Pick<LocalSandbox, "listEntriesBounded">>,
  named: string,
): Promise<boolean | undefined> {
  const whole = path.normalize(named);
  const name = path.basename(whole).normalize("NFC");
  if (name === "" || name === "." || name === ".." || sandbox.listEntriesBounded === undefined)
    return undefined;
  try {
    const { entries } = await sandbox.listEntriesBounded(path.dirname(whole), {
      maxEntries: ENTRIES,
      maxFileMetadataEntries: 0,
      deadlineAtMs: Date.now() + LOOK_FOR_MS,
    });
    const found =
      entries.find((entry) => entry.name.normalize("NFC") === name) ??
      // On a disk that takes both for one name.
      entries.find((entry) => entry.name.normalize("NFC").toLowerCase() === name.toLowerCase());
    return found === undefined ? undefined : found.kind === "directory";
  } catch {
    return undefined;
  }
}

/** Without `recursive` only an empty folder is deleted. */
export const deleteOfFolder = (
  args: unknown,
): { readonly title: string; readonly does: string; readonly detail?: string } =>
  ownField(args as Record<string, unknown>, "recursive") === true
    ? {
        title: "delete a folder and everything in it",
        does: "deletes a folder and everything in it",
        detail: "/undo cannot bring them back",
      }
    : { title: "delete an empty folder", does: "deletes a folder when nothing is in it" };
