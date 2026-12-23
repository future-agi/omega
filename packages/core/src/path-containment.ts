import { askedNow, insideRootBy, normalizedForContainment } from "./containment-lookup.js";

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
  return normalizedForContainment(value, platform, opened, askedNow);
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
  return insideRootBy(root, candidate, platform, askedNow);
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
