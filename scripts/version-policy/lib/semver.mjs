/**
 * The small part of Semantic Versioning 2.0.0 the version policy needs: parse, format, compare and
 * bump `x.y.z` versions, and order the four bump levels.
 *
 * Omega applies semver strictly from its first public release, without the major-zero exception
 * (semver item 4): a breaking change to a stable export increments the major even from 0.x. So a
 * "major" bump of 0.4.2 is 1.0.0, never 0.5.0.
 *
 * Pre-release and build suffixes are parsed and kept, and compared the way semver item 11 orders
 * them, so a release candidate sorts before its release.
 */

/** Bump levels, weakest first. `none` means the change needs no version change. */
export const BUMP_LEVELS = Object.freeze(["none", "patch", "minor", "major"]);

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/** `{ major, minor, patch, prerelease: string[], build: string[] }`, or a thrown TypeError. */
export function parseVersion(text) {
  const match = typeof text === "string" ? VERSION.exec(text.trim()) : null;
  if (!match) throw new TypeError(`not a semver x.y.z version: ${JSON.stringify(text)}`);
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
    build: match[5] ? match[5].split(".") : []
  };
}

export function isVersion(text) {
  try {
    parseVersion(text);
    return true;
  } catch {
    return false;
  }
}

export function formatVersion(version) {
  const core = `${version.major}.${version.minor}.${version.patch}`;
  const pre = version.prerelease?.length ? `-${version.prerelease.join(".")}` : "";
  const build = version.build?.length ? `+${version.build.join(".")}` : "";
  return `${core}${pre}${build}`;
}

function compareIdentifiers(a, b) {
  const numericA = /^\d+$/.test(a);
  const numericB = /^\d+$/.test(b);
  if (numericA && numericB) return Math.sign(Number(a) - Number(b));
  if (numericA) return -1;
  if (numericB) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** -1, 0 or 1. Build metadata is ignored, as semver item 10 requires. */
export function compareVersions(left, right) {
  const a = typeof left === "string" ? parseVersion(left) : left;
  const b = typeof right === "string" ? parseVersion(right) : right;
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return Math.sign(a[key] - b[key]);
  }
  // A version without a pre-release suffix sorts after the same version with one.
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    if (a.prerelease[index] === undefined) return -1;
    if (b.prerelease[index] === undefined) return 1;
    const order = compareIdentifiers(a.prerelease[index], b.prerelease[index]);
    if (order !== 0) return order;
  }
  return 0;
}

export function isBumpLevel(level) {
  return BUMP_LEVELS.includes(level);
}

/** Position of a level in BUMP_LEVELS; throws on an unknown level so a typo cannot rank as `none`. */
export function bumpRank(level) {
  const rank = BUMP_LEVELS.indexOf(level);
  if (rank === -1) throw new TypeError(`unknown bump level ${JSON.stringify(level)}; use one of ${BUMP_LEVELS.join(", ")}`);
  return rank;
}

/** The stronger of the given levels (`none` for an empty list). */
export function maxBump(levels) {
  let best = "none";
  for (const level of levels) if (bumpRank(level) > bumpRank(best)) best = level;
  return best;
}

/** The release after `version` for a bump level. A pre-release suffix is dropped. */
export function bumpVersion(version, level) {
  const from = typeof version === "string" ? parseVersion(version) : version;
  const base = { major: from.major, minor: from.minor, patch: from.patch, prerelease: [], build: [] };
  switch (level) {
    case "major":
      return formatVersion({ ...base, major: base.major + 1, minor: 0, patch: 0 });
    case "minor":
      return formatVersion({ ...base, minor: base.minor + 1, patch: 0 });
    case "patch":
      return formatVersion(from.prerelease.length ? base : { ...base, patch: base.patch + 1 });
    case "none":
      return formatVersion(base);
    default:
      throw new TypeError(`unknown bump level ${JSON.stringify(level)}`);
  }
}

/**
 * The bump level that takes `from` to `to`: `major` when the major grows, `minor` when only the
 * minor grows, `patch` when only the patch grows, `none` when they are equal. Anything else (a
 * smaller version, or a minor bump that does not reset the patch) is not a single bump and returns
 * null, so a caller can refuse it.
 */
export function bumpBetween(from, to) {
  const a = typeof from === "string" ? parseVersion(from) : from;
  const b = typeof to === "string" ? parseVersion(to) : to;
  if (compareVersions(a, b) === 0) return "none";
  for (const level of ["major", "minor", "patch"]) {
    if (bumpVersion(a, level) === formatVersion({ ...b, prerelease: [], build: [] })) return level;
  }
  return null;
}
