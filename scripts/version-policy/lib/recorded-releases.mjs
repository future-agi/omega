/**
 * What a pull request that records releases (appends to `releases` in release/version-policy.json)
 * must hold to (fix round 5, finding W4; fix round 6, finding 1). The record is append-only
 * (lib/release-history.mjs `releaseRecordProblems`); each release it appends must name a commit this
 * repository has, a commit no earlier release names, and one that builds on what came before: the
 * previous release of its major line, or, for the first release of a line, some recorded release.
 *
 * Such a release is then admitted only where the release dry-run passes at the commit it names, with
 * the version it records: the gate (check-api-changes.mjs) runs release-plan.mjs's `planRelease` on
 * that commit's files, with the releases recorded before it and its own date (`dryRunOf` says how).
 * So a version the plan would refuse (a stable break recorded as a patch or a minor, a removal whose
 * deprecation never shipped, a version that skips or lags the plan) cannot enter the record, whether
 * or not anyone ran the dry-run before building. The changesets such a change deletes are checked
 * against these commits too: a changeset leaves only with a release whose commit holds it unchanged.
 */

import { isAncestor, resolveCommit } from "./git.mjs";
import { latestOnLine, latestRelease } from "./release-history.mjs";
import { isVersion, parseVersion } from "./semver.mjs";

function descends(root, ancestor, commit) {
  try {
    return isAncestor(root, ancestor, commit);
  } catch {
    return false;
  }
}

/**
 * The releases `releases[from..]` appends, checked: { problems, recorded: [{ index, version, commit,
 * admitted }] }, `recorded` holding those whose commit this repository has, and `admitted` true for
 * those with no problem here (the ones the gate then plans at their commit).
 */
export function appendedReleases(root, releases, from) {
  const problems = [];
  const recorded = [];
  releases.forEach((release, index) => {
    if (index < from) return;
    const at = `releases[${index}] (${release?.version})`;
    let commit = null;
    try {
      commit = resolveCommit(root, release?.commit ?? "");
    } catch {
      commit = null;
    }
    if (commit === null || commit !== release.commit) {
      problems.push(`${at} names commit ${release?.commit}, which this repository does not have as a full commit id; record the commit the release was built from`);
      return;
    }
    const short = commit.slice(0, 12);
    const before = problems.length;
    const earlier = releases.slice(0, index);
    const same = earlier.find((other) => other?.commit === commit);
    if (same) problems.push(`${at} names commit ${short}, which ${same.version} already names; each release is built from a commit of its own`);
    if (isVersion(release.version ?? "")) {
      const previous = latestOnLine({ releases: earlier }, parseVersion(release.version).major);
      if (previous && !descends(root, previous.commit, commit)) {
        problems.push(`${at} at ${short} does not build on ${previous.version} (${String(previous.commit).slice(0, 12)}); a release of a line is built from a commit that descends from the line's previous release`);
      } else if (!previous && earlier.length && !earlier.some((other) => descends(root, other?.commit, commit))) {
        problems.push(`${at} at ${short} descends from no recorded release`);
      }
    }
    recorded.push({ index, version: release.version, commit, admitted: problems.length === before });
  });
  return { problems, recorded };
}

/**
 * How the dry-run that admits `releases[index]` is made, as `planRelease` options: against the
 * releases recorded before it, with its version and date. A release of a major line older than the
 * newest recorded one is a security release of that line, planned as `--line <major>`; the first
 * release is planned as the first public release.
 */
export function dryRunOf(releases, index) {
  const release = releases[index];
  const record = releases.slice(0, index);
  const options = { record, version: release.version, date: release.date };
  const newest = latestRelease({ releases: record.filter((other) => isVersion(other?.version ?? "")) });
  if (newest && isVersion(release.version ?? "") && parseVersion(release.version).major < parseVersion(newest.version).major) {
    options.line = String(parseVersion(release.version).major);
  }
  return options;
}
