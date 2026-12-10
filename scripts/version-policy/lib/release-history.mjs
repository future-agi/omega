/**
 * `release/version-policy.json`: the rules, and the record of published releases.
 *
 *   releases   [{ version, date: "YYYY-MM-DD", commit }], oldest first, one entry per published
 *              release. The release process appends one after a publish; the dry-run reads the last
 *              one to know what the next release bumps from, and reads `api-reports/` at its commit.
 *
 * Release lines (one per major) are derived, never stored: line N is current from its first release
 * until N+1.0.0 ships, then gets security fixes for `securityFixes.previousMajorMonths` more months.
 * Such a fix is the next patch release of line N, recorded after the newer releases (the record is
 * in publish order): `[1.4.0, 2.0.0, 1.4.1]` is a valid history, `[1.1.0, 1.0.1]` is not.
 */

import { bumpBetween, compareVersions, isVersion, parseVersion } from "./semver.mjs";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const COMMIT = /^[0-9a-f]{40}$/;

export function validatePolicy(policy) {
  const problems = [];
  if (policy?.schemaVersion !== 1) problems.push("schemaVersion must be 1");
  if (policy?.semver?.majorZeroException !== false) problems.push("semver.majorZeroException must be false: a breaking change always bumps the major");
  if (!Number.isInteger(policy?.deprecation?.minimumMinorReleases) || policy.deprecation.minimumMinorReleases < 1) problems.push("deprecation.minimumMinorReleases must be an integer of at least 1");
  if (!Number.isInteger(policy?.securityFixes?.previousMajorMonths) || policy.securityFixes.previousMajorMonths < 12) problems.push("securityFixes.previousMajorMonths must be at least 12");
  const first = policy?.firstPublicRelease?.version;
  if (!isVersion(first ?? "")) problems.push("firstPublicRelease.version must be an x.y.z version");
  const releases = policy?.releases;
  if (!Array.isArray(releases)) {
    problems.push("releases must be a list (empty until the first publish)");
    return problems;
  }
  const months = Number.isInteger(policy?.securityFixes?.previousMajorMonths) ? policy.securityFixes.previousMajorMonths : null;
  let highest = null;
  releases.forEach((release, index) => {
    const at = `releases[${index}]`;
    if (!isVersion(release?.version ?? "")) problems.push(`${at}.version is not x.y.z`);
    if (!DATE.test(release?.date ?? "")) problems.push(`${at}.date must be YYYY-MM-DD`);
    if (!COMMIT.test(release?.commit ?? "")) problems.push(`${at}.commit must be a full 40-character commit id`);
    if (index === 0 && isVersion(release?.version ?? "") && isVersion(first ?? "") && release.version !== first) {
      problems.push(`${at} is ${release.version}, but firstPublicRelease.version says ${first}`);
    }
    const previous = releases[index - 1];
    if (index > 0 && DATE.test(previous?.date ?? "") && DATE.test(release?.date ?? "") && release.date < previous.date) problems.push(`${at}.date is before ${previous.version}'s`);
    if (!isVersion(release?.version ?? "")) return;
    const version = release.version;
    if (highest === null || compareVersions(version, highest) > 0) {
      if (highest !== null && !parseVersion(version).prerelease.length && bumpBetween(highest, version) === null) problems.push(`${at} (${version}) skips a version after ${highest}`);
      highest = version;
      return;
    }
    // Not the newest: only the next patch of an older major line, inside its security window.
    const major = parseVersion(version).major;
    const recorded = releases.slice(0, index).filter((r) => isVersion(r?.version ?? ""));
    const lineLatest = latestOf(recorded.filter((r) => parseVersion(r.version).major === major));
    if (major >= parseVersion(highest).major || !lineLatest || bumpBetween(lineLatest.version, version) !== "patch") {
      problems.push(`${at} (${version}) is not newer than ${highest}; after a newer release only the next patch release of an older major line (a security fix) may be recorded`);
      return;
    }
    const until = months === null ? null : securityFixesEnd(recorded, major, months);
    if (until && DATE.test(release.date ?? "") && release.date > until) problems.push(`${at} (${version}) ships on ${release.date}, after ${major}.x's security fixes ended on ${until}`);
  });
  return problems;
}

function latestOf(releases) {
  return releases.length ? [...releases].sort((a, b) => compareVersions(b.version, a.version))[0] : null;
}

/** The last day line `major` gets security fixes, from the first release of the next major, or null while it is current. */
function securityFixesEnd(releases, major, months) {
  const newer = releases.filter((r) => parseVersion(r.version).major > major);
  if (!newer.length) return null;
  const nextMajor = Math.min(...newer.map((r) => parseVersion(r.version).major));
  const first = [...newer.filter((r) => parseVersion(r.version).major === nextMajor)].sort((a, b) => compareVersions(a.version, b.version))[0];
  return DATE.test(first.date ?? "") ? addMonths(first.date, months) : null;
}

/** The newest release of major line `major`, or null when that line has none. */
export function latestOnLine(policy, major) {
  return latestOf((policy.releases ?? []).filter((release) => isVersion(release?.version ?? "") && parseVersion(release.version).major === major));
}

/**
 * Problems with a change to the release record: every release recorded at the base stays, in place
 * and unedited. A release that moved its commit forward would let a later change count as released.
 */
export function releaseRecordProblems(base, head) {
  if (!Array.isArray(base) || !Array.isArray(head)) return [];
  const problems = [];
  const show = (release) => `${release?.version} ${release?.date} ${release?.commit}`;
  base.forEach((release, index) => {
    const now = head[index];
    if (!now) problems.push(`releases[${index}] (${release?.version}) is recorded on the base and gone here; a published release stays in the record`);
    else if (show(now) !== show(release)) problems.push(`releases[${index}] was ${show(release)} and this change makes it ${show(now)}; a recorded release is never edited, only appended to`);
  });
  return problems;
}

/** The newest release on the main line (the highest version), or null before the first publish. */
export function latestRelease(policy) {
  const releases = policy.releases ?? [];
  if (releases.length === 0) return null;
  return [...releases].sort((a, b) => compareVersions(b.version, a.version))[0];
}

function addMonths(date, months) {
  const [year, month, day] = date.split("-").map(Number);
  const target = new Date(Date.UTC(year, month - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target.toISOString().slice(0, 10);
}

/**
 * One row per major: { major, firstRelease, latest, status: "current" | "security fixes" | "ended",
 * securityFixesUntil }. `today` is YYYY-MM-DD.
 */
export function releaseLines(policy, today) {
  const months = policy.securityFixes.previousMajorMonths;
  const byMajor = new Map();
  for (const release of policy.releases ?? []) {
    const major = parseVersion(release.version).major;
    const line = byMajor.get(major) ?? { major, firstRelease: release, latest: release };
    if (compareVersions(release.version, line.firstRelease.version) < 0) line.firstRelease = release;
    if (compareVersions(release.version, line.latest.version) > 0) line.latest = release;
    byMajor.set(major, line);
  }
  const majors = [...byMajor.keys()].sort((a, b) => a - b);
  return majors.map((major, index) => {
    const line = byMajor.get(major);
    const next = byMajor.get(majors[index + 1]);
    if (!next) return { major, firstRelease: line.firstRelease.version, latest: line.latest.version, status: "current", securityFixesUntil: null };
    const until = addMonths(next.firstRelease.date, months);
    return { major, firstRelease: line.firstRelease.version, latest: line.latest.version, status: today <= until ? "security fixes" : "ended", securityFixesUntil: until };
  });
}

export { addMonths };
