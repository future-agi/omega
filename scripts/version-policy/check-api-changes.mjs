#!/usr/bin/env node
/**
 * UP-03: an API report change needs a changeset that bumps enough.
 *
 *   node scripts/version-policy/check-api-changes.mjs --base <ref> [--head <ref>] [--json <file>]
 *
 * Compares `api-reports/` at the merge base of `--base` and `--head` (default HEAD) with
 * `api-reports/` at `--head`, item by item (lib/api-diff.mjs), over every entry point that the
 * stability file lists at the base OR at the head: an entry point removed or renamed is a removal of
 * the entry and of every item it exported, at its base tier. It also reads the changesets the change
 * ADDS (`.changeset/*.md` present at head and not at the base: a changeset already on the base was a
 * different change's, and counting it would let one old file waive every later change; one edited in
 * place may reword or raise, never weaken, what it said on the base). A change
 * that is not a release (it records no new release in `release/version-policy.json`) may not delete
 * or rename a changeset of the base, nor add a copy of one; and no change rewrites a recorded
 * release: the release record is only ever appended to. A change that does record releases appends
 * each at a commit of this repository that no earlier release names and that builds on the line's
 * previous release (lib/recorded-releases.mjs), where the release dry-run passes with the version it
 * records (release-plan.mjs, run on that commit's files against the releases recorded before it),
 * and deletes only the changesets one of those commits holds unchanged: what the release shipped, not
 * what is still pending.
 *
 * For each package whose reports changed, the strongest bump the findings need (lib/stability.mjs
 * `requiredBumpFor`: a break of a stable item needs a major, every other API change a minor) must be
 * met by an added changeset that names the package. A changeset's `api-compatible` annotation lowers
 * the one changed stable item it names to a minor (never a removal); an annotation that matches no
 * such finding is an error, so it cannot become a blanket waiver. Every added changeset must also parse
 * (lib/changesets.mjs). A break of an evolving item, a lowered evolving tier included, also needs an
 * `Upgrade:` paragraph in a changeset that names its package, because it ships in a minor release.
 * The stability file is read at both commits: lowering a stable entry's tier is itself a break that
 * needs a major (any other tier change a minor), and every finding is judged at the stricter tier.
 *
 * Modes, always named in the output and the JSON:
 *   bootstrap   the base has no api-reports/: the reports are being introduced, nothing to compare
 *   compare     the normal case
 * Exit 0 pass, 1 fail, 2 cannot run (a ref that does not resolve, a malformed report).
 */

import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { applyTierHistory, assessApiChanges, unexplainedEvolvingBreaks } from "./lib/api-assessment.mjs";
import { parseReport } from "./lib/api-report-model.mjs";
import { isChangesetPath, parseChangeset } from "./lib/changesets.mjs";
import { listFilesAt, mergeBase, readFileAt, resolveCommit } from "./lib/git.mjs";
import { REPO_ROOT, REPORTS_DIRECTORY, STABILITY_FILE, VERSION_POLICY_FILE, entriesAcross, entryIndex, releasablePackages, releasablePackagesAcross } from "./lib/policy.mjs";
import { appendedReleases, dryRunOf } from "./lib/recorded-releases.mjs";
import { releaseRecordProblems } from "./lib/release-history.mjs";
import { bumpRank, maxBump } from "./lib/semver.mjs";
import { reportKey } from "./lib/stability.mjs";
import { commitTree } from "./lib/tree.mjs";
import { planRelease } from "./release-plan.mjs";

const DISTRIBUTION_FILE = "release/distribution.json";

/** The reports at `commit` of the entry points in `entries`; any other report is a problem. */
function readReports(root, commit, entries, problems) {
  const byFile = new Map([...entries.values()].map((record) => [record.file, record]));
  const reports = new Map();
  for (const file of listFilesAt(root, commit, REPORTS_DIRECTORY)) {
    if (!file.endsWith(".api.md")) continue;
    const record = byFile.get(file);
    if (!record) {
      problems.push(`${file} (at ${commit.slice(0, 12)}) is not the report of any entry point in ${STABILITY_FILE}`);
      continue;
    }
    try {
      reports.set(reportKey(record.package, record.entry), { ...record, report: parseReport(readFileAt(root, commit, file)) });
    } catch (error) {
      throw new Error(`${file} at ${commit.slice(0, 12)}: ${error.message}`);
    }
  }
  return reports;
}

/** The stability file as committed at `commit`, or null when that commit has none. */
function stabilityAt(root, commit) {
  const text = readFileAt(root, commit, STABILITY_FILE);
  return text === null ? null : JSON.parse(text);
}

/** The validated distribution's workspace ship names at `commit`, or null when its evidence is unavailable. */
function distributedPackagesAt(root, commit) {
  const text = readFileAt(root, commit, DISTRIBUTION_FILE);
  if (text === null) return null;
  try {
    const { ship } = validateDistribution(JSON.parse(text));
    return new Set([...ship.libraries, ship.cli]);
  } catch {
    // Missing, unparseable or invalid metadata cannot prove that a package stopped shipping.
    // Disable only the exemption: changeset, report and release-history problems still accumulate.
    return null;
  }
}

/** `release/version-policy.json` at `commit`, parsed, or null when that commit has none. */
function policyAt(root, commit) {
  const text = readFileAt(root, commit, VERSION_POLICY_FILE);
  return text === null ? null : JSON.parse(text);
}

/**
 * What an edit to a base changeset weakens: a package it no longer names, a lower bump, or a lost
 * `Upgrade:` paragraph. The change the changeset describes was judged on the base with them, so an
 * edit may reword or raise it, never lower what it promised. One exception
 * (the computer-use-provider unpublish): before any release is
 * recorded, a package the base ships and this change stops shipping (`unpublished`) can never ship
 * the change, so dropping or lowering its entry promises nothing less. Once a release is recorded,
 * stopping a package ships through the normal path.
 */
function weakenedBy(before, after, unpublished = new Set()) {
  const problems = [];
  for (const [name, bump] of Object.entries(before.packages)) {
    if (unpublished.has(name)) continue;
    if (after.packages[name] === undefined) problems.push(`no longer names ${name}`);
    else if (bumpRank(after.packages[name]) < bumpRank(bump)) problems.push(`lowers ${name} from ${bump} to ${after.packages[name]}`);
  }
  if (before.upgrade && !after.upgrade) problems.push("drops its Upgrade: paragraph");
  return problems;
}

/**
 * The changesets this change adds, parsed, and the problems with what it did to the base's: a
 * changeset leaves `.changeset/` only in the release that ships it, so outside a release a deleted
 * or renamed base changeset is a problem (a rename would otherwise count as added and lend an
 * earlier change's bump to this one), and so is an added file that copies a base changeset. A change
 * that records releases (`recorded`: their commits, null when it records none) may delete a base
 * changeset only when one of those commits holds it with the same text, so it shipped there (fix
 * round 5, finding W4). A base changeset edited in place must still parse and may not be weakened
 * (`weakenedBy`).
 */
function changesetsOfChange(root, baseCommit, headCommit, knownPackages, recorded, problems, unpublished = new Set()) {
  const textOf = (commit, file) => readFileAt(root, commit, file)?.replace(/\r\n/g, "\n").trim() ?? null;
  const baseFiles = listFilesAt(root, baseCommit, ".changeset").filter(isChangesetPath);
  const headFiles = listFilesAt(root, headCommit, ".changeset").filter(isChangesetPath);
  const kept = new Set(headFiles);
  const baseTexts = new Map(baseFiles.map((file) => [textOf(baseCommit, file), file]));
  for (const file of baseFiles.filter((name) => !kept.has(name))) {
    if (!recorded) {
      problems.push(`${file} is on the base and this change deletes or renames it; a changeset leaves only with the release that ships it (one that appends to releases in ${VERSION_POLICY_FILE})`);
      continue;
    }
    const text = textOf(baseCommit, file);
    if (recorded.some(({ commit }) => textOf(commit, file) === text)) continue;
    const releases = recorded.map(({ version, commit }) => `${version} at ${commit.slice(0, 12)}`).join(", ") || "none that this repository has";
    problems.push(`${file} is on the base and this change deletes it, but no release it records shipped it (${releases}): a changeset leaves only with the release whose commit holds it unchanged`);
  }
  for (const file of baseFiles.filter((name) => kept.has(name) && textOf(baseCommit, name) !== textOf(headCommit, name))) {
    const was = parseChangeset(readFileAt(root, baseCommit, file), { file, knownPackages });
    const is = parseChangeset(readFileAt(root, headCommit, file), { file, knownPackages });
    problems.push(...is.errors);
    for (const weakened of weakenedBy(was, is, unpublished)) problems.push(`${file} is on the base and this change edits it so that it ${weakened}; an edit may reword a changeset or raise its bump, not lower what the change it describes was judged with`);
  }
  const before = new Set(baseFiles);
  const added = [];
  for (const file of headFiles.filter((name) => !before.has(name)).sort()) {
    const copied = baseTexts.get(textOf(headCommit, file));
    if (copied) {
      problems.push(`${file} repeats ${copied}, a changeset already on the base; a changeset describes the change that adds it`);
      continue;
    }
    added.push(parseChangeset(readFileAt(root, headCommit, file), { file, knownPackages }));
  }
  return added;
}

/**
 * The release dry-run of each admitted release at the commit it names (fix round 6, finding 1): the
 * plan made there, against the releases recorded before it, must be the version recorded and pass.
 * Returns one row per release for the summary; its problems go to `problems`.
 */
function recordedReleasePlans(root, releases, recorded, problems) {
  const rows = [];
  for (const release of recorded.filter((candidate) => candidate.admitted)) {
    const at = `${VERSION_POLICY_FILE}: releases[${release.index}] (${release.version}) at ${release.commit.slice(0, 12)}`;
    const options = dryRunOf(releases, release.index);
    const command = `release-plan.mjs${options.line ? ` --line ${options.line}` : ""} --version ${release.version}`;
    let plan;
    try {
      plan = planRelease({ root, tree: commitTree(root, release.commit), ...options });
    } catch (error) {
      problems.push(`${at}: the release dry-run (${command}) cannot run at that commit: ${error.message}`);
      rows.push({ version: release.version, commit: release.commit, plan: null, problems: 1 });
      continue;
    }
    for (const problem of plan.problems) problems.push(`${at}: the release dry-run there (${command}, with the releases recorded before it) fails, so the record cannot say it was released: ${problem}`);
    rows.push({ version: release.version, commit: release.commit, plan: plan.version, problems: plan.problems.length });
  }
  return rows;
}

/** The whole check, as data. */
export function checkApiChanges({ root = REPO_ROOT, base, head = "HEAD" }) {
  const headCommit = resolveCommit(root, head);
  const baseCommit = mergeBase(root, resolveCommit(root, base), headCommit);
  const stability = stabilityAt(root, headCommit);
  if (!stability) throw new Error(`${STABILITY_FILE} is missing at ${headCommit.slice(0, 12)}`);
  const baseStability = stabilityAt(root, baseCommit);
  const known = releasablePackagesAcross(stability, baseStability);
  const problems = [];
  const releases = { base: policyAt(root, baseCommit)?.releases ?? [], head: policyAt(root, headCommit)?.releases ?? [] };
  problems.push(...releaseRecordProblems(releases.base, releases.head).map((problem) => `${VERSION_POLICY_FILE}: ${problem}`));
  let recorded = null;
  let releasePlans = [];
  if (releases.head.length > releases.base.length) {
    const appended = appendedReleases(root, releases.head, releases.base.length);
    problems.push(...appended.problems.map((problem) => `${VERSION_POLICY_FILE}: ${problem}`));
    recorded = appended.recorded;
    releasePlans = recordedReleasePlans(root, releases.head, recorded, problems);
  }
  // Packages the base ships and the head does not, while no release is recorded yet (see weakenedBy): gone from the
  // head's stability file AND from the head's distribution ship list (its libraries and its CLI), so removing only the
  // stability metadata of a package that still ships exempts nothing. Missing or invalid head distribution exempts nothing.
  const shippedAtHead = releasablePackages(stability);
  const distributedAtHead = distributedPackagesAt(root, headCommit);
  const unpublished = releases.head.length === 0 && distributedAtHead !== null
    ? new Set([...releasablePackages(baseStability)].filter((name) => !shippedAtHead.has(name) && !distributedAtHead.has(name)))
    : new Set();
  const changesets = changesetsOfChange(root, baseCommit, headCommit, known, recorded, problems, unpublished);
  for (const changeset of changesets) problems.push(...changeset.errors);

  const baseFiles = listFilesAt(root, baseCommit, REPORTS_DIRECTORY).filter((file) => file.endsWith(".api.md"));
  const summary = { base: baseCommit, head: headCommit, mode: baseFiles.length === 0 ? "bootstrap" : "compare", changesets: changesets.map((c) => ({ file: c.file, label: c.label, packages: c.packages })), releasePlans, packages: {}, findings: [], problems };
  // Head reports are read against the head's entries only, so a report left behind for an entry point
  // the head no longer lists is a problem, not a silent stand-in for the removed entry.
  const headReports = readReports(root, headCommit, entryIndex(stability), problems);
  if (summary.mode === "bootstrap") {
    summary.note = `bootstrap: ${baseCommit.slice(0, 12)} has no ${REPORTS_DIRECTORY}/, so the ${headReports.size} reports at ${headCommit.slice(0, 12)} are the first baseline; no changeset is required for them`;
    return summary;
  }
  if (!baseStability) {
    problems.push(`${baseCommit.slice(0, 12)} has ${REPORTS_DIRECTORY}/ but no ${STABILITY_FILE}, so the tier of an entry point removed since then is unknown`);
    return summary;
  }
  const entries = entriesAcross(stability, baseStability);
  const tierChanges = applyTierHistory(entries, new Map([...entryIndex(baseStability)].map(([key, record]) => [key, record.tier])));
  // A base report that neither stability file tiers was already a stray at the base, and failed there.
  const baseReports = readReports(root, baseCommit, entries, []);
  const compatible = changesets.flatMap((changeset) => changeset.compatible.map((record) => ({ ...record, file: changeset.file })));
  const { findings, needed, unusedAnnotations } = assessApiChanges({ entries, before: baseReports, after: headReports, compatible });
  for (const change of tierChanges) needed.set(change.package, maxBump([needed.get(change.package) ?? "none", change.bump]));
  summary.findings = [...tierChanges, ...findings];
  for (const waiver of unusedAnnotations) {
    problems.push(`${waiver.file}: api-compatible ${waiver.package}${waiver.entry === "." ? "" : waiver.entry.slice(1)}#${waiver.item} matches no changed or newly required stable or evolving item in this change (a removal is never compatible); remove it`);
  }
  for (const [packageName, bump] of needed) {
    const offered = maxBump(changesets.filter((c) => c.errors.length === 0 && c.packages[packageName]).map((c) => c.packages[packageName]));
    summary.packages[packageName] = { needs: bump, offered };
    if (bumpRank(offered) >= bumpRank(bump)) continue;
    const examples = summary.findings.filter((f) => f.package === packageName && f.bump === bump).slice(0, 5).map((f) => `${f.change} ${f.item} (${f.entry}, ${f.tier})`);
    problems.push(offered === "none"
      ? `${packageName}: its API reports changed and no changeset added here names it; add one that bumps ${bump} or more (.changeset/README.md). For example: ${examples.join("; ")}`
      : `${packageName}: the API changes need ${bump}, the added changesets bump only ${offered}. For example: ${examples.join("; ")}`);
  }
  // A break of an evolving item ships in a minor release: users then need to know what to change.
  // A lowered tier is such a break too, so the tier findings are read here with the API ones.
  for (const finding of unexplainedEvolvingBreaks(summary.findings, changesets)) {
    problems.push(`${finding.package}: ${finding.change} ${finding.item} (${finding.entry}) breaks an evolving item; a changeset that names ${finding.package} needs an "Upgrade:" paragraph that says what to change`);
  }
  return summary;
}

function main() {
  const { values } = parseArgs({ options: { base: { type: "string" }, head: { type: "string", default: "HEAD" }, json: { type: "string" }, root: { type: "string" } } });
  if (!values.base) {
    process.stderr.write("usage: check-api-changes.mjs --base <ref> [--head <ref>] [--json <file>]\n");
    process.exit(2);
  }
  let summary;
  try {
    summary = checkApiChanges({ root: values.root ? path.resolve(values.root) : REPO_ROOT, base: values.base, head: values.head });
  } catch (error) {
    process.stderr.write(`check-api-changes: ${error.message}\n`);
    process.exit(2);
  }
  if (values.json) writeFileSync(values.json, `${JSON.stringify(summary, null, 2)}\n`);
  const range = `${summary.base.slice(0, 12)}..${summary.head.slice(0, 12)}`;
  if (summary.note) process.stdout.write(`${summary.note}\n`);
  for (const row of summary.releasePlans) process.stdout.write(`recorded ${row.version} at ${row.commit.slice(0, 12)}: the dry-run there plans ${row.plan ?? "nothing it can run"}${row.problems ? `, with ${row.problems} problem(s)` : ", and passes"}\n`);
  for (const [name, { needs, offered }] of Object.entries(summary.packages)) process.stdout.write(`${name}: API changes need ${needs}; added changesets bump ${offered}\n`);
  for (const problem of summary.problems) process.stdout.write(`FAIL ${problem}\n`);
  process.stdout.write(`check-api-changes [${summary.mode}] ${range}: ${summary.findings.length} API finding(s), ${summary.changesets.length} added changeset(s), ${summary.problems.length} problem(s)\n`);
  process.exit(summary.problems.length ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { validateDistribution } from "../release/coordinates.mjs";
