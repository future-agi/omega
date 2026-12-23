/**
 * The copies of remembered facts in the shared brain (`insights-brain.json`), when the facts are deleted: by `/forget`, the model's
 * `forget` tool, `/delete --all`, `omega memory delete <id> --erase` and `omega memory erase`. The model's `remember` puts one there
 * for a fact of the project, and it must not outlive the fact.
 */
import { homedir } from "node:os";
import type { JsonObject, MemoryRecord } from "@omega/core";
import {
  brainDirsOf,
  countInsightsOfSessions,
  eraseRememberedCopies,
} from "../society/brain-store.js";
import type { ChatFilesPlace } from "./forget-original-files.js";

export interface BrainCopiesErased {
  /** The memories whose copy is still there. */
  readonly kept: ReadonlySet<string>;
  /** For the screen: one line per file that still holds a copy, with its path. */
  readonly lines: readonly string[];
  /** The same for a `--json` receipt. */
  readonly files: readonly JsonObject[];
}

/** Removes the copies of `deleted`, then says which are left. It never throws. */
export async function eraseBrainCopies(
  deleted: readonly MemoryRecord[],
  place: ChatFilesPlace,
): Promise<BrainCopiesErased> {
  const left = [];
  for (const dir of brainDirsOf(place.args, place)) {
    const answer = await eraseRememberedCopies(dir, deleted);
    if (answer !== undefined) left.push(answer);
  }
  return {
    kept: new Set(left.flatMap(({ memoryIds }) => memoryIds)),
    lines: left.map(
      ({ file, memoryIds, reason }) =>
        `  the copy of ${memoryIds.length === 1 ? "a remembered fact" : `${memoryIds.length} remembered facts`} in ${shownPath(file)} NOT erased: ${reason}`,
    ),
    files: left.map(({ file, memoryIds, reason }) => ({
      file: shownPath(file),
      recordIds: [...memoryIds],
      erased: false,
      reason,
    })),
  };
}

/** The files that still hold notes from the deleted sessions, for the receipt of `/delete --all`: what a team of agents learned stays. */
export async function brainNotesOfSessions(
  sessionIds: ReadonlySet<string>,
  place: ChatFilesPlace,
): Promise<readonly { readonly file: string; readonly count: number }[]> {
  const found = await Promise.all(
    brainDirsOf(place.args, place).map((dir) => countInsightsOfSessions(dir, sessionIds)),
  );
  return found.filter(({ count }) => count > 0).map(({ file, count }) => ({ file: shownPath(file), count }));
}

function shownPath(file: string): string {
  const home = homedir();
  return home.length > 1 && file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
}
