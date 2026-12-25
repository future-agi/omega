// Ends a reload loop: one concern. Studio does not reload for the file its own output goes to (packages/studio
// watch/watcher.ts). It cannot know a file that another program fills with that output (`omega dev | tee studio.txt`), or
// that a program writes whenever Studio has reloaded: each reload changes the file, and the change starts the next reload.
// Such a file is changed right after a reload ends, every time. After RELOADS_IN_A_ROW of those reloads Studio no longer
// reloads for it and says so. An editor that saves a text every moment while a person types looks the same, so the file is
// left out only while it goes on like that: its first change after QUIET_MS without one reloads again. Only a copy of
// Studio's own output stays left out, since what an agent prints during a run goes there too. A module or a settings file is
// never left out: it is what a reload is for.

import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import path from "node:path";

/** How many reloads in a row the same file may bring by a change right after the reload before. */
export const RELOADS_IN_A_ROW = 3;
/** How long after a reload ended a change still counts as an answer to it. */
export const RIGHT_AFTER_MS = 400;
/** How long a file that was left out must stay unchanged for its next change to reload again. */
export const QUIET_MS = 5_000;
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

/** The line omega dev prints when a reload starts, with the files that changed (dev-start.ts devEventLine). */
const RELOADING_LINE = /\bReloading: (.+) changed\r?$/gm;
/** How much of a file's end is looked at for it. */
const END_BYTES = 65_536;

/**
 * Whether a program copies Studio's output into `name`: its end then holds the lines of the last reloads, which name the
 * file itself. A text that only quotes such a line names another one.
 */
function holdsStudioOutput(root: string, name: string): boolean {
  const file = path.join(root, name);
  let descriptor: number | undefined;
  try {
    if (!statSync(file).isFile()) return false;
    descriptor = openSync(file, "r");
    const size = fstatSync(descriptor).size;
    const start = Math.max(0, size - END_BYTES);
    const end = Buffer.alloc(size - start);
    readSync(descriptor, end, 0, end.length, start);
    // Windows PowerShell writes UTF-16, two bytes a character: from an even byte on, and with zero bytes.
    const text = end.includes(0)
      ? end.subarray(start % 2).toString("utf16le")
      : end.toString("utf8");
    return [...text.matchAll(RELOADING_LINE)].some((line) =>
      `, ${line[1]}, `.includes(`, ${name}, `),
    );
  } catch {
    return false;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

/** The line for a file Studio no longer reloads for; `studioOutput` when Studio's own output is copied into it. */
export function notReloadingLine(file: string, studioOutput: boolean): string {
  const why = studioOutput
    ? "a program writes Studio's own output into it, so each reload changes it. Write it"
    : `it changed right after each of the last ${RELOADS_IN_A_ROW} reloads. Its first change after ${QUIET_MS / 1_000} quiet seconds ` +
      "reloads again. If a program writes it while Studio runs, write it";
  return `Studio no longer reloads for ${file}: ${why} outside the project or into a file ending .log.`;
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
  /** Each file left out for now, with the time of its last change. */
  const leftOut = new Map<string, number>();
  const studioOutput = new Set<string>();
  return async (files) => {
    const next = new Map<string, number>();
    const wanted: string[] = [];
    for (const file of files) {
      if (studioOutput.has(file)) continue;
      const at = LOADED_FILE.test(file) ? undefined : writtenAt(path.join(root, file));
      const answered =
        endedAt !== undefined &&
        at !== undefined &&
        at >= endedAt - RIGHT_BEFORE_MS &&
        at <= endedAt + RIGHT_AFTER_MS;
      const now = Date.now();
      const changedBefore = leftOut.get(file);
      if (changedBefore !== undefined) {
        leftOut.set(file, now);
        if (answered || now - changedBefore < QUIET_MS) continue;
        leftOut.delete(file);
      }
      const inARow = answered ? (answers.get(file) ?? 0) + 1 : 0;
      if (inARow >= RELOADS_IN_A_ROW) {
        const copied = holdsStudioOutput(root, file);
        if (copied) studioOutput.add(file);
        else leftOut.set(file, now);
        say(notReloadingLine(file, copied));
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
