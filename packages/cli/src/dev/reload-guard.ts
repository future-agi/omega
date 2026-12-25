// Ends a reload loop: one concern. Studio does not reload for the file its own output goes to (packages/studio
// watch/watcher.ts). It cannot know a file that another program fills with that output (`omega dev | tee studio.txt`), or
// that a program writes whenever Studio has reloaded: each reload changes the file, and the change starts the next reload.
// Such a file is changed right after a reload ends, every time. After RELOADS_IN_A_ROW of those reloads Studio no longer
// reloads for it and says so. A module or a settings file is never left out: it is what a reload is for, and an editor
// that saves by itself while a person types changes one as often.

import { statSync } from "node:fs";
import path from "node:path";

/** How many reloads in a row the same file may bring by a change right after the reload before. */
export const RELOADS_IN_A_ROW = 3;
/** How long after a reload ended a change still counts as an answer to it. */
export const RIGHT_AFTER_MS = 400;
/** The last line of a reload may be written just before the reload's promise settles. */
const RIGHT_BEFORE_MS = 100;

/** Modules and settings: what a project loads. */
const LOADED_FILE = /\.(?:[cm]?[jt]sx?|json|py|toml|ya?ml)$|(?:^|\/)\.env[^/]*$/i;

/** When the file was last written (epoch ms), or undefined when it is gone. */
function writtenAt(file: string): number | undefined {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

/** The line for a file Studio no longer reloads for. */
export function notReloadingLine(file: string): string {
  return (
    `Studio no longer reloads for ${file}: it changed right after each of the last ${RELOADS_IN_A_ROW} reloads, so a program writes it ` +
    "while Studio runs. Write it outside the project or into a file ending .log. Restart omega dev to watch it again."
  );
}

/**
 * `reload`, without the files that keep it going (above). Files are relative to `root`, as the watcher reports them. A
 * batch that holds only such files reloads nothing.
 */
export function withoutReloadLoops(
  root: string,
  reload: (files: readonly string[]) => Promise<void>,
  say: (line: string) => void,
): (files: readonly string[]) => Promise<void> {
  let endedAt: number | undefined;
  let answers = new Map<string, number>();
  const leftOut = new Set<string>();
  return async (files) => {
    const next = new Map<string, number>();
    const wanted: string[] = [];
    for (const file of files) {
      if (leftOut.has(file)) continue;
      const at = LOADED_FILE.test(file) ? undefined : writtenAt(path.join(root, file));
      const answered =
        endedAt !== undefined &&
        at !== undefined &&
        at >= endedAt - RIGHT_BEFORE_MS &&
        at <= endedAt + RIGHT_AFTER_MS;
      const inARow = answered ? (answers.get(file) ?? 0) + 1 : 0;
      if (inARow >= RELOADS_IN_A_ROW) {
        leftOut.add(file);
        say(notReloadingLine(file));
        continue;
      }
      next.set(file, inARow);
      wanted.push(file);
    }
    if (wanted.length === 0) return;
    answers = next;
    try {
      await reload(wanted);
    } finally {
      endedAt = Date.now();
    }
  };
}
