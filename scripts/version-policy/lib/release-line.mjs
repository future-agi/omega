/**
 * Planning a security release of an older major line from its maintenance branch `release/<N>.x`
 * (release-plan.mjs `--line N`; fix round 3, finding 2).
 *
 * The branch is cut at the commit the line's newest release was built from (its `commit` in the
 * release record). That commit carries neither the record of its own release (appended after the
 * publish, on the default branch) nor of the newer major, and it still holds what its release
 * shipped: the changesets, and the entries under `## Unreleased` in CHANGELOG.md. So on such a
 * branch the dry-run:
 *
 *   - reads the release record from the default branch (`--record-from origin/<default>`, which CI
 *     passes on `release/<N>.x`): the record is written there and only there, and this branch's own
 *     record must agree with it (every release it records is in the default branch's, unedited);
 *   - treats a changeset present at the line's newest release commit, with the same text, as shipped
 *     in that release, and likewise a Breaking entry already under `## Unreleased` there: what is
 *     pending is what the branch added since.
 */

import { changelogEntries } from "./changelog.mjs";
import { readFileAt, resolveCommit } from "./git.mjs";
import { VERSION_POLICY_FILE } from "./policy.mjs";
import { latestOnLine, latestRelease } from "./release-history.mjs";
import { parseVersion } from "./semver.mjs";

const show = (release) => `${release?.version} ${release?.date} ${release?.commit}`;
const normalize = (text) => text.replace(/\r\n/g, "\n").trim();
const RECORD_HINT = `on a maintenance branch release/<N>.x, read the record from the default branch: --record-from origin/main (CI does)`;

/**
 * The release record at `ref`, and the problems with this branch's record against it. Throws when
 * the ref or its record cannot be read: a dry-run that cannot see the record must not plan.
 */
export function recordFrom(root, ref, localReleases) {
  const commit = resolveCommit(root, ref);
  const text = readFileAt(root, commit, VERSION_POLICY_FILE);
  if (text === null) throw new Error(`${ref} (${commit.slice(0, 12)}) has no ${VERSION_POLICY_FILE} to read the release record from`);
  let releases;
  try {
    releases = JSON.parse(text).releases;
  } catch (error) {
    throw new Error(`${VERSION_POLICY_FILE} at ${ref}: ${error.message}`);
  }
  if (!Array.isArray(releases)) throw new Error(`${VERSION_POLICY_FILE} at ${ref} has no releases list`);
  const problems = [];
  for (const local of Array.isArray(localReleases) ? localReleases : []) {
    const there = releases.find((release) => release?.version === local?.version);
    if (!there) problems.push(`this branch records ${show(local)}, which ${ref} does not; a release is recorded on the default branch`);
    else if (show(there) !== show(local)) problems.push(`this branch records ${show(local)} and ${ref} records ${show(there)}; a recorded release is never edited`);
  }
  return { releases, problems };
}

/** The release `--line` patches: the newest release of that older major line, or a problem. */
export function lineRelease(policy, line, source, problems) {
  const newest = latestRelease(policy);
  if (!/^\d+$/.test(String(line))) problems.push(`--line ${JSON.stringify(line)} is not a major version number`);
  else if (!newest) problems.push(`--line ${line}: ${source} records no release, so there is no older line to patch (${RECORD_HINT})`);
  else if (Number(line) >= parseVersion(newest.version).major) problems.push(`--line ${line}: ${newest.version} is the newest release ${source} records, so ${line}.x is not an older line: plan a release of the current line without --line, or, ${RECORD_HINT}`);
  else {
    const last = latestOnLine(policy, Number(line));
    if (!last) problems.push(`--line ${line}: no ${line}.x release is recorded in ${source}`);
    return last;
  }
  return null;
}

/**
 * The pending changesets and CHANGELOG Breaking entries of `tree` (lib/tree.mjs) once what the
 * release built from `commit` already held is set aside: a changeset at the same path with the same
 * text, and each Breaking entry under `## Unreleased` there (counted, so a second identical entry
 * stays pending).
 */
export function unshipped(tree, commit, changesets, breakingEntries) {
  const root = tree.root;
  const shippedChangesets = [];
  const pending = changesets.filter((changeset) => {
    const then = readFileAt(root, commit, changeset.file);
    const now = tree.read(changeset.file);
    const same = then !== null && now !== null && normalize(then) === normalize(now);
    if (same) shippedChangesets.push(changeset.file);
    return !same;
  });
  const text = readFileAt(root, commit, "CHANGELOG.md");
  const then = text === null ? [] : changelogEntries(text).entries;
  const left = [...then];
  const entries = breakingEntries.filter((entry) => {
    const index = left.indexOf(entry);
    if (index === -1) return true;
    left.splice(index, 1);
    return false;
  });
  return { changesets: pending, entries, shippedChangesets, shippedEntries: breakingEntries.length - entries.length };
}

const MAINTENANCE_BRANCH = /^(?:refs\/heads\/)?release\/(\d+)\.x$/;

/** The major line a maintenance branch name `release/<N>.x` serves, or null for any other branch. */
export function maintenanceLine(branch) {
  return MAINTENANCE_BRANCH.exec(branch ?? "")?.[1] ?? null;
}

/**
 * A plan made on a checked-out maintenance branch must be the plan of its line: without `--line`
 * the branch's own record (which knows neither its release nor the newer major) would plan a
 * first or next release of the wrong line and pass.
 */
export function branchProblems(branch, line, recordRef) {
  const served = maintenanceLine(branch);
  if (served === null) return [];
  const command = `--line ${served} --record-from origin/main`;
  if (line === undefined) return [`${branch} is the maintenance branch of ${served}.x: plan its release with ${command}`];
  if (String(line) !== served) return [`--line ${line} on ${branch}, the maintenance branch of ${served}.x: plan with ${command}`];
  if (recordRef === undefined) return [`${branch} does not record its own releases: add --record-from origin/main (the default branch's record)`];
  return [];
}
