/**
 * @module path-lookups
 *
 * Filesystem questions asked about many paths in one walk of a command line (where does this path really lead, is it a
 * link), each asked once. The answers hold for that walk only: make new lookups for the next command.
 */
import { realpath } from "node:fs/promises";
import path from "node:path";
import { isNormalizedInside, NOTHING_THERE, normalizedPlace } from "./containment-lookup.js";
import { askDisk, lookupSpelling, withoutDevicePrefix } from "./disk-paths.js";
import { isPathInsideRoot } from "./path-containment.js";

export type PathLookup<T> = (absolute: string) => Promise<T | undefined>;

/**
 * Past this many characters no directory or link is looked up. A system call takes a path of 4,096 bytes (Windows 32,767
 * characters); this is twice that, for one relative to a directory whose own path is long.
 */
export const LONGEST_PATH = process.platform === "win32" ? 65_536 : 8_192;

/** A {@link PathLookup} that remembers its answers. */
export interface RememberingLookup<T> extends PathLookup<T> {
  /** Asks the disk once more about every path it was asked about: whether an answer is another one now. */
  readonly changed: () => Promise<boolean>;
}

/** What the disk says of a path that does not exist; every other failure is `undefined`. */
const GONE = Symbol("does not exist");

/**
 * `ask`, called once per spelling, with `undefined` for a path it fails on (`whenMissing` for one that does not exist).
 * Nothing is asked about a path below one that does not exist (`ENOENT`): it does not exist either. Any other failure says
 * nothing about the paths below. Nor is anything asked about a path past {@link LONGEST_PATH}, or one that {@link askDisk}
 * does not look up; the answer is then `undefined`, or what `away` says of one behind a link to another computer.
 */
export function pathLookup<T extends string>(
  ask: (absolute: string) => Promise<T>,
  whenMissing?: T,
  away?: (place: string) => T,
): RememberingLookup<T> {
  const answers = new Map<string, Promise<T | undefined>>();
  const missing = new Set<string>();
  const found = new Map<string, T | undefined | typeof GONE>();
  const parentOf = (absolute: string): string =>
    absolute.slice(0, Math.max(0, absolute.lastIndexOf(path.sep)));
  const belowMissing = (absolute: string): boolean => {
    let above = absolute;
    for (let level = 0; level < 4; level += 1) {
      // a walk asks about the directories nearest a path before it goes further up
      above = parentOf(above);
      if (missing.has(above)) {
        missing.add(absolute);
        return true;
      }
    }
    return false;
  };
  const answerFor = (absolute: string): Promise<T | undefined | typeof GONE> =>
    askDisk(absolute, ask, away).catch((error: unknown) =>
      (error as NodeJS.ErrnoException).code === "ENOENT" ? GONE : undefined,
    );
  const read = async (absolute: string): Promise<T | undefined> => {
    const answer = await answerFor(absolute);
    found.set(absolute, answer);
    if (answer !== GONE) return answer;
    missing.add(absolute);
    return whenMissing;
  };
  const lookup = (absolute: string): Promise<T | undefined> => {
    let answer = answers.get(absolute);
    if (answer === undefined) {
      if (absolute.length > LONGEST_PATH) answer = Promise.resolve(undefined);
      else answer = belowMissing(absolute) ? Promise.resolve(whenMissing) : read(absolute);
      answers.set(absolute, answer);
    }
    return answer;
  };
  const changed = async (): Promise<boolean> => {
    // while its parent does not exist, neither does a path below it
    const again = [...found].filter(
      ([absolute, was]) => was !== GONE || !missing.has(parentOf(absolute)),
    );
    const differs = again.map(async ([absolute, was]) => (await answerFor(absolute)) !== was);
    return (await Promise.all(differs)).includes(true);
  };
  return Object.assign(lookup, { changed });
}

/** A Windows path as {@link isNormalizedInside} compares it, without a look at the disk. */
const byText = (value: string): string =>
  path.win32.normalize(withoutDevicePrefix(value.replaceAll("/", "\\"))).toLowerCase();

/** The lookups of one check of a command line. With `remember` false, every question reads the disk. */
export class PathReads {
  private readonly made: RememberingLookup<string>[] = [];
  /** Where a path really leads, or {@link NOTHING_THERE}, shared by the whole check. */
  private readonly disk: PathLookup<string>;
  /** What {@link inside} compares for a path, found once for the whole check. */
  private readonly place: PathLookup<string>;

  constructor(private readonly remember: boolean) {
    this.disk = this.lookup(
      (absolute) =>
        realpath(absolute).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return NOTHING_THERE;
          throw error;
        }),
      NOTHING_THERE,
      (place) => place,
    );
    this.place = this.once((value) => normalizedPlace(value, this.disk));
  }

  /** Where a path really leads, shared by the whole check. */
  readonly realPath: PathLookup<string> = async (absolute) =>
    (await this.disk(absolute)) || undefined;

  /**
   * What `isPathInsideRoot` says, from the paths this check has read: on Windows it looks up both paths, and a check compares
   * the same few hundreds of times. A spelling that {@link normalizedPlace} does not read is asked about each time instead, as
   * `isPathInsideRoot` does, and is not among the paths read once more; a sandbox resolves its paths first.
   */
  async inside(root: string, candidate: string): Promise<boolean> {
    if (process.platform !== "win32") return isPathInsideRoot(root, candidate);
    // A protected path can be a link to another computer: what lies below that place is told by its text.
    if (lookupSpelling(root) === undefined)
      return isNormalizedInside(byText(root), byText(candidate), process.platform);
    if (!this.remember) return isPathInsideRoot(root, candidate);
    const at = await this.place(root);
    const place = at === undefined ? undefined : await this.place(candidate);
    return at === undefined || place === undefined
      ? isPathInsideRoot(root, candidate)
      : isNormalizedInside(at, place, process.platform);
  }

  /** {@link pathLookup}; without memory, a path that does not exist is `undefined` like any other failure. */
  lookup<T extends string>(
    ask: (absolute: string) => Promise<T>,
    whenMissing?: T,
    away?: (place: string) => T,
  ): PathLookup<T> {
    if (!this.remember)
      return async (absolute) =>
        absolute.length > LONGEST_PATH
          ? undefined
          : askDisk(absolute, ask, away).catch(() => undefined);
    const lookup = pathLookup(ask, whenMissing, away);
    this.made.push(lookup);
    return lookup;
  }

  /** `ask`, called once per path: the line's words often name the same few, and an answer can take many reads. */
  once(ask: PathLookup<string>): PathLookup<string> {
    if (!this.remember) return ask;
    const answers = new Map<string, Promise<string | undefined>>();
    return (absolute) => {
      const answer = answers.get(absolute) ?? ask(absolute);
      answers.set(absolute, answer);
      return answer;
    };
  }

  /** Whether the disk now answers another way about a path the check read. */
  async changed(): Promise<boolean> {
    return (await Promise.all(this.made.map((lookup) => lookup.changed()))).includes(true);
  }
}

/**
 * `check`, reading each path once. Before a result that refuses nothing is used, every path is read once more; if the disk
 * answers another way about one, the check is made again and reads the disk for every question.
 */
export async function checkReadingOnce<T>(
  check: (reads: PathReads) => Promise<T>,
  refuses: (result: T) => boolean = () => false,
): Promise<T> {
  const reads = new PathReads(true);
  const result = await check(reads);
  return refuses(result) || !(await reads.changed()) ? result : check(new PathReads(false));
}

/**
 * {@link checkReadingOnce} for a check that mostly compares paths. Only on Windows does a comparison read the disk; elsewhere
 * reading each path once more would cost more than it saves, and every question reads the disk.
 */
export function checkComparing<T>(
  check: (reads: PathReads) => Promise<T>,
  refuses: (result: T) => boolean,
): Promise<T> {
  return process.platform === "win32"
    ? checkReadingOnce(check, refuses)
    : check(new PathReads(false));
}

/** The bytes one system call takes for a path, its end included. */
const SYSTEM_PATH =
  process.platform === "win32" ? 32_767 : process.platform === "darwin" ? 1_024 : 4_096;

/**
 * Whether a path goes on below a directory that exists and is too long to look up, so that where it leads is not known.
 */
export async function cannotBeResolved(
  absolute: string,
  realPath: PathLookup<string>,
): Promise<boolean> {
  if (absolute.length * 3 < SYSTEM_PATH || Buffer.byteLength(absolute) < SYSTEM_PATH) return false;
  let bytes = 0;
  let from = 0;
  for (;;) {
    const next = absolute.indexOf(path.sep, from + 1);
    const to = next === -1 ? absolute.length : next;
    const part = Buffer.byteLength(absolute.slice(from, to));
    if (bytes + part >= SYSTEM_PATH) {
      // The first directory that cannot be looked up: no name is longer than 255 bytes.
      return from > 0 && part <= 256 && (await realPath(absolute.slice(0, from))) !== undefined;
    }
    bytes += part;
    from = to;
  }
}

/** What a refusal names for such a path. */
export const UNRESOLVED = "unknown, because the path is too long to resolve";
