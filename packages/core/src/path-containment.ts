import { realpathSync } from "node:fs";
import path from "node:path";
import { lookupSpelling, withoutDevicePrefix } from "./disk-paths.js";

/**
 * Normalize a path for containment comparisons without changing the filesystem path used for I/O.
 * Windows accepts several spellings for the same filesystem path; native realpath calls below are
 * also used when available to resolve aliases such as 8.3 names and junctions, except for a path on
 * another computer that is not on the share of an `opened` folder.
 */
export function normalizePathForContainment(
  value: string,
  platform: NodeJS.Platform = process.platform,
  opened: readonly string[] = [],
): string {
  if (platform !== "win32") return path.normalize(value);

  const withoutPrefix = withoutDevicePrefix(value.replaceAll("/", "\\"));
  const canonical =
    platform === process.platform
      ? realpathWithNearestExistingAncestor(withoutPrefix, opened)
      : undefined;
  return path.win32.normalize(canonical ?? withoutPrefix).toLowerCase();
}

/**
 * Returns true when candidate is root itself or a descendant of root. On Windows comparison is
 * case-insensitive and accepts drive-letter, UNC, extended-length and device path spellings.
 */
export function isPathInsideRoot(
  root: string,
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normalizedRoot = normalizePathForContainment(root, platform, [root]);
  const opened = [root, normalizedRoot];
  const normalizedCandidate = normalizePathForContainment(candidate, platform, opened);
  const pathApi = platform === "win32" ? path.win32 : path;
  const separator = platform === "win32" ? "\\" : path.sep;
  const rootName = pathApi.parse(normalizedRoot).root;
  return normalizedRoot === rootName
    ? normalizedCandidate.startsWith(normalizedRoot)
    : normalizedCandidate === normalizedRoot ||
        normalizedCandidate.startsWith(`${normalizedRoot}${separator}`);
}

/** Returns true only for a non-root descendant of root. */
export function isPathStrictlyInsideRoot(
  root: string,
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!isPathInsideRoot(root, candidate, platform)) return false;
  const normalizedRoot = normalizePathForContainment(root, platform, [root]);
  const opened = [root, normalizedRoot];
  return normalizedRoot !== normalizePathForContainment(candidate, platform, opened);
}

function realpathWithNearestExistingAncestor(
  value: string,
  opened: readonly string[],
): string | undefined {
  if (lookupSpelling(value, opened) === undefined) return undefined;
  const suffix: string[] = [];
  let current = value;
  for (;;) {
    try {
      return path.win32.join(realpathSync.native(current), ...suffix.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
    }
    const parent = path.win32.dirname(current);
    if (parent === current) return undefined;
    suffix.push(path.win32.basename(current));
    current = parent;
  }
}
