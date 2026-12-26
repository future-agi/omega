/**
 * @module sandbox-kept-out
 *
 * The line a command gets on stderr when it failed and names a place outside those it may write. The program itself says
 * "Permission denied", which sends its reader to `chmod`, `sudo` or another try. Nobody can see here what the program really
 * tried, so the line is a condition.
 */
import { accessSync, constants, lstatSync, statSync } from "node:fs";
import path from "node:path";
import { canonicalizeForPolicy } from "./sandbox-kernel-rules.js";

const REFUSED =
  /permission denied|operation not permitted|read-only file system|EACCES|EPERM|EROFS|access to the path .* is denied/iu;
/** The same said by Bundler and pnpm, which name the place a few lines further down. */
const REFUSED_BELOW = /while trying to write to$|ERR_PNPM_UNEXPECTED_STORE/u;
/** A program that could not be started says the same words. */
const STARTED = /\b(?:exec|execve|spawn|spawnSync)\b/u;
/** An absolute path in a line: in quotes, or up to the words after it as a shell writes them, or up to the next space. */
const PATHS = [
  /(?<=["'`‘])\/[^"'`’\n]+(?=["'`’])/gu,
  /(?<=^|[\s:])\/(?:(?!: )[^"'`‘’\n])+(?=: (?:permission denied|operation not permitted|read-only file system))/giu,
  /(?<=^|[\s(=:])\/[^\s"'`‘’:,;)]+/gu,
];
/** Folders whose names can be other computers: a look at one can wait for it. */
const FAR = /^\/(?:net|Network)\//u;
/** So many places are looked at in one output, and so much of a place is said. */
const MOST = 50;
const LONGEST = 200;

export interface KeptOutInput {
  /** The canonical paths that the command may write. */
  readonly writableRoots: readonly string[];
  /** Places that another word is about: those closed for reading too, and the shared folders for temporary files. */
  readonly closed: readonly string[];
  /** Whether the same command may write this place the next time. */
  readonly nextTime?: (place: string) => boolean;
}

const within = (folder: string, place: string): boolean =>
  place === folder || place.startsWith(folder.endsWith(path.sep) ? folder : `${folder}${path.sep}`);

const allows = (place: string, mode: number): boolean => {
  try {
    accessSync(place, mode);
    return true;
  } catch {
    return false;
  }
};

/** Whether the person could write there: otherwise it was not the isolation that did not let the command. */
function couldWrite(place: string): boolean {
  for (let at = place; ; at = path.dirname(at)) {
    if (lstatSync(at, { throwIfNoEntry: false }) !== undefined) return allows(at, constants.W_OK);
    if (at === path.dirname(at)) return false;
  }
}

/** Whether something else explains the words: the person cannot read what is there, or it was started and is no program. */
function hasOtherCause(place: string, line: string, exitCode: number): boolean {
  const found = statSync(place, { throwIfNoEntry: false });
  if (found === undefined) return false;
  if (!allows(place, constants.R_OK)) return true;
  return (
    (exitCode === 126 || STARTED.test(line)) &&
    (found.isDirectory() || !allows(place, constants.X_OK))
  );
}

/** The first place in `text` that the command may not write, although the person could. */
export function keptOutOf(text: string, input: KeptOutInput, exitCode = 1): string | undefined {
  const lines = text.split("\n");
  let looked = 0;
  for (const [at, line] of lines.entries()) {
    if (line.length > 4_000) continue;
    const said = REFUSED.test(line)
      ? line
      : REFUSED_BELOW.test(line)
        ? lines
            .slice(at + 1, at + 5)
            .join("\n")
            .slice(0, 8_000)
        : "";
    for (const pattern of said === "" ? [] : PATHS)
      for (const [named] of said.matchAll(pattern)) {
        if (++looked > MOST) return undefined;
        if (FAR.test(named)) continue;
        try {
          const place = canonicalizeForPolicy(path.resolve(named));
          const known = [...input.writableRoots, ...input.closed];
          if (known.some((folder) => within(folder, place))) continue;
          if (couldWrite(place) && !hasOtherCause(place, line, exitCode)) return place;
        } catch {
          // A name that no disk takes.
        }
      }
  }
  return undefined;
}

/** `result` with that line, where its output says that a place outside was refused. */
export function withKeptOutNote<
  T extends { readonly exitCode: number; readonly stdout: string; readonly stderr: string },
>(result: T, input: KeptOutInput): T {
  const { exitCode, stdout, stderr } = result;
  if (exitCode === 0) return result;
  const place =
    keptOutOf(stderr.slice(-60_000), input, exitCode) ??
    keptOutOf(stdout.slice(-60_000), input, exitCode);
  if (place === undefined) return result;
  // The program chose these words: they stand in quotes, not longer than a path is, with no colour or cursor code and no quote in them.
  const clean = place.replace(/[\p{C}\p{Zl}\p{Zp}"]/gu, "?");
  const shown = clean.length > LONGEST ? `${clean.slice(0, LONGEST)}…` : clean;
  const note =
    `omega: "${shown}" is outside the places this command may write (this project and its own folders for temporary files and downloads). ` +
    (input.nextTime?.(place) === true
      ? "It has a folder of its own for that now: run the same command once more."
      : "If it tried to write there, another try ends the same way; the person can run it in a terminal of their own.");
  return {
    ...result,
    stderr: `${stderr}${stderr === "" || stderr.endsWith("\n") ? "" : "\n"}${note}\n`,
  };
}
