/**
 * @module containment-lookup
 *
 * What `isPathInsideRoot` (path-containment.ts) compares on Windows, for a check that reads each path once (`PathReads.inside`).
 */
import path from "node:path";
import { lookupSpelling, withoutDevicePrefix } from "./disk-paths.js";

/** What the disk says of a path that does not exist; no real path is empty. */
export const NOTHING_THERE = "";

/** Where a path really leads: {@link NOTHING_THERE} when it does not exist, `undefined` when the disk does not say. */
export type DiskAnswer = (spelling: string) => Promise<string | undefined>;

/** Whether one normalized path is another one or lies below it. */
export function isNormalizedInside(
  normalizedRoot: string,
  normalizedCandidate: string,
  platform: NodeJS.Platform,
): boolean {
  const pathApi = platform === "win32" ? path.win32 : path;
  const separator = platform === "win32" ? "\\" : path.sep;
  const rootName = pathApi.parse(normalizedRoot).root;
  return normalizedRoot === rootName
    ? normalizedCandidate.startsWith(normalizedRoot)
    : normalizedCandidate === normalizedRoot ||
        normalizedCandidate.startsWith(`${normalizedRoot}${separator}`);
}

/** How many folders above a path that does not exist are asked about one by one, before the steps get longer. */
const ONE_BY_ONE = 3;

/**
 * What `normalizePathForContainment` gives for a Windows path, read through `ask`. `undefined` for a spelling that is not
 * looked up as it stands (one with `.`, `..` or a separator at its end, another computer, a device): the caller then compares
 * with `isPathInsideRoot`, which decides on it as it always does.
 */
export async function normalizedPlace(value: string, ask: DiskAnswer): Promise<string | undefined> {
  const spelling = withoutDevicePrefix(value.replaceAll("/", "\\"));
  if (path.win32.normalize(spelling) !== spelling || lookupSpelling(spelling) !== spelling)
    return undefined;
  if (spelling.endsWith("\\") && path.win32.dirname(spelling) !== spelling) return undefined;
  let there = spelling;
  let real = await ask(there);
  for (let steps = 0; real === NOTHING_THERE; steps += 1) {
    const above = steps < ONE_BY_ONE ? path.win32.dirname(there) : await nearestThere(there, ask);
    real = above === there ? undefined : await ask(above);
    there = above;
  }
  const place = real === undefined ? spelling : path.win32.join(real, spelling.slice(there.length));
  return path.win32.normalize(place).toLowerCase();
}

/**
 * The nearest folder above `missing` that is not missing, or `missing` when there is none. Below a folder that does not exist
 * nothing exists, so it is found in steps: the slashes of an inline script are a path of a thousand folders.
 */
async function nearestThere(missing: string, ask: DiskAnswer): Promise<string> {
  const ends = [path.win32.parse(missing).root.length];
  for (let at = missing.indexOf("\\", ends[0]); at > 0; at = missing.indexOf("\\", at + 1))
    ends.push(at);
  const isThere = async (index: number): Promise<boolean> =>
    (await ask(missing.slice(0, ends[index]))) !== NOTHING_THERE;
  let gone = ends.length;
  let there = Math.max(gone - 1, 0);
  for (let step = 2; !(await isThere(there)); step *= 2) {
    if (there === 0) return missing;
    gone = there;
    there = Math.max(gone - step, 0);
  }
  while (gone - there > 1) {
    const middle = (there + gone) >> 1;
    if (await isThere(middle)) there = middle;
    else gone = middle;
  }
  return missing.slice(0, ends[there]);
}
