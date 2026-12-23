/**
 * @module containment-lookup
 *
 * The comparison behind `isPathInsideRoot` (path-containment.ts), with the question to the disk handed in: a check of a command
 * line compares a few paths hundreds of times, and answers each from what it has read already (`PathReads.inside`).
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import { lookupSpelling, withoutDevicePrefix } from "./disk-paths.js";

/** What the disk says of a path that does not exist; no real path is empty. */
export const NOTHING_THERE = "";

/** Where a path really leads: {@link NOTHING_THERE} when it does not exist, `undefined` when the disk does not say. */
export type DiskAnswer = (spelling: string) => string | undefined;

/** Whether an error of a lookup says that the path does not exist. */
export function saysNothingIsThere(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** {@link DiskAnswer} from the disk as it is now. */
export function askedNow(spelling: string): string | undefined {
  try {
    return realpathSync.native(spelling);
  } catch (error) {
    return saysNothingIsThere(error) ? NOTHING_THERE : undefined;
  }
}

/** `normalizePathForContainment`, asking `disk` where a path leads. */
export function normalizedForContainment(
  value: string,
  platform: NodeJS.Platform,
  opened: readonly string[],
  disk: DiskAnswer,
): string {
  if (platform !== "win32") return path.normalize(value);

  const withoutPrefix = comparedSpelling(value);
  const canonical =
    platform === process.platform
      ? realpathWithNearestExistingAncestor(withoutPrefix, opened, disk)
      : undefined;
  return path.win32.normalize(canonical ?? withoutPrefix).toLowerCase();
}

/** `isPathInsideRoot`, asking `disk` where a path leads. */
export function insideRootBy(
  root: string,
  candidate: string,
  platform: NodeJS.Platform,
  disk: DiskAnswer,
): boolean {
  const normalizedRoot = normalizedForContainment(root, platform, [root], disk);
  const opened = [root, normalizedRoot];
  const normalizedCandidate = normalizedForContainment(candidate, platform, opened, disk);
  const pathApi = platform === "win32" ? path.win32 : path;
  const separator = platform === "win32" ? "\\" : path.sep;
  const rootName = pathApi.parse(normalizedRoot).root;
  return normalizedRoot === rootName
    ? normalizedCandidate.startsWith(normalizedRoot)
    : normalizedCandidate === normalizedRoot ||
        normalizedCandidate.startsWith(`${normalizedRoot}${separator}`);
}

/** The spelling of a Windows path that is looked up and compared. */
function comparedSpelling(value: string): string {
  return withoutDevicePrefix(value.replaceAll("/", "\\"));
}

function realpathWithNearestExistingAncestor(
  value: string,
  opened: readonly string[],
  disk: DiskAnswer,
): string | undefined {
  if (lookupSpelling(value, opened) === undefined) return undefined;
  const suffix: string[] = [];
  let current = value;
  for (;;) {
    const real = disk(current);
    if (real === undefined) return undefined;
    if (real !== NOTHING_THERE) return path.win32.join(real, ...suffix.reverse());
    const parent = path.win32.dirname(current);
    if (parent === current) return undefined;
    suffix.push(path.win32.basename(current));
    current = parent;
  }
}

/**
 * The spellings the comparison will ask the disk about for `value`, read through `ask` into `answers`, from the path itself up
 * to the first one that exists. A spelling that is not looked up as it stands (another computer, a device, one that is not
 * normal) is left out: the comparison decides on it as it always does.
 */
export async function readForContainment(
  value: string,
  ask: (spelling: string) => Promise<string | undefined>,
  answers: Map<string, string | undefined>,
): Promise<void> {
  let current = comparedSpelling(value);
  for (;;) {
    if (!answers.has(current)) {
      if (lookupSpelling(current) !== current || path.win32.normalize(current) !== current) return;
      answers.set(current, await ask(current));
    }
    if (answers.get(current) !== NOTHING_THERE) return;
    const parent = path.win32.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}
