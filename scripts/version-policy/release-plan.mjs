#!/usr/bin/env node
/**
 * The release dry-run (E17): what the next release's version is, and whether the policy allows it.
 *
 *   node scripts/version-policy/release-plan.mjs [--version x.y.z] [--line <major>]
 *          [--needs-whats-new] [--record-from <ref>] [--date YYYY-MM-DD] [--json <file>] [--notes <file>] [--full-notes <file>]
 *
 * Reads the pending changesets (`.changeset/*.md`; a release deletes those it ships), the last release
 * (`release/version-policy.json`), the changelogs, package names, `.github/workflow-policy.json`
 * and `api-reports/` now and at the last release's commit. Publishes and writes nothing in the
 * repository. "Now" is the working tree, or (`planRelease({ tree })`, lib/tree.mjs) the files of one
 * commit, planned from that commit: the pull-request gate plans each release a change records at the
 * commit it names, with the releases recorded before it and its own version and date, and records
 * only a release whose plan there passes (check-api-changes.mjs, fix round 6, finding 1).
 *
 * The last release is the newest one, or with `--line N` the newest N.x release: the plan of a
 * security fix for an older major line, from that line's maintenance branch (`release/N.x`). Such a
 * release is a patch, every pending changeset is `Security:`, and the line must still be inside its
 * security window on `--date`. `--record-from <ref>` reads the release record from that ref (the
 * default branch, where releases are recorded) instead of the working tree, and checks that this
 * branch's record agrees with it; with `--line`, a changeset or Breaking changelog entry that the
 * line's newest release commit already held shipped in that release (lib/release-line.mjs).
 *
 * Fails when:
 *   - a pending changeset is malformed or names a package the release does not ship, or a changelog
 *     writes its Unreleased or Breaking heading or an entry's `- ` in a form the plan does not read;
 *   - a Breaking changeset, or any changelog's Unreleased Breaking entry, ships in a non-major release;
 *   - `--version` (the version the release would be built as) is not the planned version;
 *   - the API changed since the last release by more than the planned bump allows (the same rule as
 *     the pull-request gate, summed over every change since the release, over every entry point
 *     the release or today lists, tiers judged at the stricter of the release's and today's);
 *   - a stable item or entry point is removed that was not `@deprecated` in the last release, so
 *     the deprecation never shipped in a minor release;
 *   - an evolving item broke since the last release and no pending changeset that names its package
 *     has an `Upgrade:` paragraph (the gate's rule, asked again of what the release ships);
 *   - `release/version-policy.json` itself is invalid, or the last release's commit is not an
 *     ancestor of HEAD (the record names a commit this history did not release from);
 *   - the notes are longer than the text of a GitHub release may be, in their shortest form too
 *     (lib/github-release-text.mjs; `--notes` writes what the release shows, `--full-notes` all of it);
 *   - with `--needs-whats-new`, or by itself in the pull request of a release: the release brings more than repairs and the chat has no lines
 *     "New" for it, or they are old, too long or for another version (lib/whats-new.mjs);
 *   - with `--line`: the bump is not a patch, a changeset is not `Security:`, or the line's security
 *     fixes have ended;
 *   - the checked-out branch is a maintenance branch `release/<N>.x` and the plan is not `--line N`
 *     with `--record-from`.
 * Before the first publish there is no last release: the plan is `firstPublicRelease.version`, and
 * the checks against a previous release are reported as not applicable.
 */

import { loadDistribution, validateDistribution } from "../release/coordinates.mjs";
import { notesNameMapper } from "./lib/notes-names.mjs";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { applyTierHistory, assessApiChanges, unexplainedEvolvingBreaks } from "./lib/api-assessment.mjs";
import { parseReport } from "./lib/api-report-model.mjs";
import { CHANGESET_LABELS, readChangesets } from "./lib/changesets.mjs";
import { changelogEntries, changelogEntryRecords, changelogFormatProblems, fencedLines } from "./lib/changelog.mjs";
import { checkedOutBranch, isAncestor, listFilesAt, readFileAt, resolveCommit } from "./lib/git.mjs";
import { NOTES_FORMS, RELEASE_NOTES_MAX, countedChanges, fullNotesLine, shortChangeset } from "./lib/github-release-text.mjs";
import { REPO_ROOT, REPORTS_DIRECTORY, STABILITY_FILE, VERSION_POLICY_FILE, entriesAcross, entryIndex, releasablePackagesAcross } from "./lib/policy.mjs";
import { addMonths, latestRelease, releaseLines, validatePolicy } from "./lib/release-history.mjs";
import { branchProblems, lineRelease, recordFrom, unshipped } from "./lib/release-line.mjs";
import { bumpBetween, bumpRank, bumpVersion, isVersion, maxBump } from "./lib/semver.mjs";
import { readTreeJson, workingTree } from "./lib/tree.mjs";
import { WHATS_NEW_FILE, checkWhatsNew, isReleasePullRequest } from "./lib/whats-new.mjs";

/** A report's text parsed, or an error that names the file and where it was read. */
function parseAt(text, file, where) {
  try {
    return parseReport(text);
  } catch (error) {
    throw new Error(`${file} ${where}: ${error.message}`);
  }
}

function reportsFromTree(tree, entries) {
  const reports = new Map();
  for (const [key, record] of entries) {
    const text = tree.read(record.file);
    if (text !== null) reports.set(key, { ...record, report: parseAt(text, record.file, tree.where) });
  }
  return reports;
}

/** The reports at `commit` of `entries`, and the report files there that none of them owns. */
function reportsAtCommit(root, commit, entries) {
  const present = new Set(listFilesAt(root, commit, REPORTS_DIRECTORY).filter((file) => file.endsWith(".api.md")));
  const reports = new Map();
  for (const [key, record] of entries) {
    if (present.has(record.file)) reports.set(key, { ...record, report: parseAt(readFileAt(root, commit, record.file), record.file, `at ${commit.slice(0, 12)}`) });
  }
  const owned = new Set([...entries.values()].map((record) => record.file));
  return { reports, any: present.size > 0, untiered: [...present].filter((file) => !owned.has(file)).sort() };
}

/** The last release's commit and its stability file (null when absent), or a problem. */
function releaseSnapshot(tree, last, problems) {
  const root = tree.root;
  if (!last) return { commit: null, stability: null };
  let commit;
  try {
    commit = resolveCommit(root, last.commit);
  } catch (error) {
    problems.push(`the last release ${last.version} names commit ${last.commit}, which this clone cannot read: ${error.message}`);
    return { commit: null, stability: null };
  }
  if (!isAncestor(root, commit, tree.head)) {
    const head = tree.commit ? tree.commit.slice(0, 12) : "HEAD";
    problems.push(`the last release ${last.version} names commit ${commit.slice(0, 12)}, which is not an ancestor of ${head}; a release is built from this history, so its record must name a commit in it`);
    return { commit: null, stability: null };
  }
  const text = readFileAt(root, commit, STABILITY_FILE);
  try {
    return { commit, stability: text === null ? null : JSON.parse(text) };
  } catch (error) {
    throw new Error(`${STABILITY_FILE} at the last release ${last.version} (${commit.slice(0, 12)}): ${error.message}`);
  }
}

/**
 * The notes: the changesets by section, under Breaking the changelogs' entries (changelogBreaking) no Breaking changeset says, and each relative link passed through `link` (notesLinks). `form`: one of NOTES_FORMS, a shorter one where the notes are too long for GitHub.
 */
export function releaseNotes(plan, changesets, changelogs = [], link = null, distribution = loadDistribution(), { form = "full" } = {}) {
  const names = notesNameMapper(distribution);
  const lines = [`# ${plan.version}${plan.date ? ` (${plan.date})` : ""}`, ""];
  if (form !== "full") lines.push(fullNotesLine(form, link?.(".changeset", "", false)), "");
  for (const label of CHANGESET_LABELS) {
    const items = changesets.filter((changeset) => changeset.label === label);
    const groups = label === "Breaking" ? uncoveredBreaking(changelogs, items) : [];
    if (!items.length && !groups.length) continue;
    const counted = countedChanges(form, label, items.length);
    const listed = counted ? [counted] : items.map((item) => absoluteLinks(names.map(changesetLine(form === "full" ? item : shortChangeset(item)), item.file), "", link));
    lines.push(`## ${label}`, "", ...listed);
    lines.push(...(items.length ? [""] : []), ...groups.flatMap((group) => groupLines(group, link, names)));
  }
  names.finish();
  return `${lines.join("\n").trimEnd()}\n`;
}

/** The checks only a security release of an older line makes: a patch, of Security changesets, in the window. */
function checkOlderLine(plan, policy, line, date, valid, checks, problems) {
  if (plan.bump !== "patch" && plan.bump !== "none") problems.push(`a ${line}.x release ships security fixes only, as a patch; the pending changesets bump ${plan.bump}`);
  for (const changeset of valid.filter((c) => c.label !== "Security")) problems.push(`${changeset.file} is "${changeset.label}:"; a ${line}.x release ships only "Security:" changesets (other fixes go to the current major)`);
  const row = releaseLines(policy, date).find((candidate) => candidate.major === Number(line));
  const ended = row?.status === "ended";
  if (ended) problems.push(`${line}.x's security fixes ended on ${row.securityFixesUntil}; it gets no more releases`);
  checks.push({ check: "security-window", result: ended ? "fail" : "pass", detail: `${line}.x gets security fixes until ${row?.securityFixesUntil ?? "the next major ships"}` });
}

/**
 * The plan. `tree` (lib/tree.mjs) is what is read as "now", the working tree by default; `record`,
 * when given, is the release record to plan against instead of the tree's own (the gate passes the
 * releases recorded before the one it checks). A plan of a commit's tree belongs to no checked-out
 * branch. A supplied tree owns every repository read, including history and release refs;
 * `root` only selects the default working tree when no tree is supplied.
 */
export function planRelease({ root = REPO_ROOT, tree = workingTree(root), version, line, needsWhatsNew = false, recordFrom: recordRef, record: givenRecord, branch = tree.commit ? null : checkedOutBranch(tree.root), date = new Date().toISOString().slice(0, 10) } = {}) {
  if (givenRecord !== undefined && recordRef !== undefined) throw new Error("planRelease takes a record or a ref to read it from, not both");
  const problems = [...branchProblems(branch, line, recordRef)];
  const checks = [];
  const local = readTreeJson(tree, VERSION_POLICY_FILE);
  let policy = givenRecord === undefined ? local : { ...local, releases: givenRecord };
  let source = givenRecord === undefined ? VERSION_POLICY_FILE : "the release record";
  if (recordRef !== undefined) {
    // The rules are this branch's; the record of releases is the default branch's.
    const record = recordFrom(tree.root, recordRef, local.releases);
    problems.push(...record.problems.map((problem) => `${VERSION_POLICY_FILE}: ${problem}`));
    policy = { ...local, releases: record.releases };
    source = `${recordRef}:${VERSION_POLICY_FILE}`;
    const own = Array.isArray(local.releases) ? local.releases.length : 0;
    checks.push({ check: "release-record", result: record.problems.length ? "fail" : "pass", detail: `${record.releases.length} release(s) read from ${recordRef}; this branch records ${own}, ${record.problems.length ? `and ${record.problems.length} of them disagree with ${recordRef} (see problems)` : "all of them there unedited"}` });
  }
  for (const problem of validatePolicy(policy)) problems.push(`${source}: ${problem}`);
  const stability = readTreeJson(tree, STABILITY_FILE);
  const readable = Array.isArray(policy.releases);
  const last = !readable ? null : line === undefined ? latestRelease(policy) : lineRelease(policy, line, source, problems);
  const release = releaseSnapshot(tree, last, problems);
  // A changeset may name a package the last release shipped and this one drops: that is the change.
  let changesets = readChangesets(tree, { knownPackages: releasablePackagesAcross(stability, release.stability) });
  let changelog = changelogEntries(tree.read("CHANGELOG.md") ?? "");
  if (line !== undefined && release.commit) {
    // A maintenance branch starts at the line's newest release, which still holds what it shipped.
    const left = unshipped(tree, release.commit, changesets, changelog.entries);
    changesets = left.changesets;
    changelog = { ...changelog, entries: left.entries };
    checks.push({ check: "shipped-in-last-release", result: "info", detail: `${left.shippedChangesets.length} changeset(s) and ${left.shippedEntries} Breaking changelog entr${left.shippedEntries === 1 ? "y" : "ies"} were already at ${last.version}'s commit, so they shipped in it` });
  }
  for (const changeset of changesets) problems.push(...changeset.errors);
  const valid = changesets.filter((changeset) => changeset.errors.length === 0);
  const breakingChangesets = valid.filter((changeset) => changeset.label === "Breaking");
  const { groups: changelogs, packageEntries } = changelogBreaking(tree, { shippedAt: line !== undefined ? release.commit : null, problems });
  const plan = { date, last: last ? last.version : null, bump: null, version: null, changesets: changesets.length, breakingChangesets: breakingChangesets.length, changelogBreakingEntries: changelog.entries.length, changelogEntries: changelog.entries, packageChangelogBreakingEntries: packageEntries.length, checks, warnings: [], problems };

  if (line !== undefined && !last) {
    plan.kind = "line";
    plan.line = String(line);
  } else if (!last) {
    plan.kind = "first";
    plan.version = policy.firstPublicRelease?.version ?? null;
    plan.bump = "first";
    checks.push({ check: "breaking-bumps-major", result: "not applicable", detail: `no release yet: the first public release is ${plan.version}; ${changelog.entries.length} Breaking entries in CHANGELOG.md, ${packageEntries.length} in package changelogs and ${breakingChangesets.length} Breaking changesets ship in it` });
    checks.push({ check: "api-since-last-release", result: "not applicable", detail: "no release yet, so no released API to compare with" });
    checks.push({ check: "deprecation-window", result: "not applicable", detail: "no release yet, so nothing published can be removed" });
  } else {
    plan.kind = line === undefined ? "next" : "line";
    if (line !== undefined) plan.line = String(line);
    const bump = maxBump(valid.flatMap((changeset) => Object.values(changeset.packages)));
    plan.bump = bump;
    plan.version = bump === "none" ? null : bumpVersion(last.version, bump);
    const breakingSources = [...breakingChangesets.map((c) => `${c.file}: ${c.summary}`), ...changelog.entries.map((entry) => `CHANGELOG.md Unreleased Breaking: ${entry.split("\n", 1)[0].slice(0, 100)}`), ...packageEntries];
    if (breakingSources.length && bump !== "major") {
      for (const source of breakingSources) problems.push(`a Breaking entry would ship in ${plan.version ?? "a release"} (${bump} from ${last.version}), which does not bump the major: ${source}`);
      checks.push({ check: "breaking-bumps-major", result: "fail", detail: `${breakingSources.length} Breaking entr${breakingSources.length === 1 ? "y" : "ies"}, planned bump ${bump}` });
    } else {
      checks.push({ check: "breaking-bumps-major", result: "pass", detail: breakingSources.length ? `${breakingSources.length} Breaking entries, ${last.version} -> ${plan.version} is a major` : "no Breaking entries pending" });
    }

    const releaseCommit = release.commit;
    if (releaseCommit) {
      // Every entry point the release or today lists: one dropped since the release is compared too.
      const entries = entriesAcross(stability, release.stability);
      const released = reportsAtCommit(tree.root, releaseCommit, entries);
      if (!released.any) {
        problems.push(`the last release ${last.version} (${releaseCommit.slice(0, 12)}) has no ${REPORTS_DIRECTORY}/; every release after the version policy must carry its reports`);
      } else if (!release.stability) {
        problems.push(`the last release ${last.version} (${releaseCommit.slice(0, 12)}) has ${REPORTS_DIRECTORY}/ but no ${STABILITY_FILE}, so the tiers it promised are unknown`);
      } else {
        for (const file of released.untiered) problems.push(`${file} at the last release ${last.version} is the report of no entry point in ${STABILITY_FILE} then or now, so its removal cannot be judged`);
        const releasedTiers = new Map([...entryIndex(release.stability)].map(([key, record]) => [key, record.tier]));
        const tierChanges = applyTierHistory(entries, releasedTiers);
        // Today's reports only for today's entries: a report left behind cannot mask a removal.
        const now = reportsFromTree(tree, entryIndex(stability));
        const compatible = valid.flatMap((changeset) => changeset.compatible.map((record) => ({ ...record, file: changeset.file })));
        const { findings: apiFindings, needed } = assessApiChanges({ entries, before: released.reports, after: now, compatible });
        const findings = [...tierChanges, ...apiFindings];
        const need = maxBump([...needed.values(), ...tierChanges.map((change) => change.bump)]);
        plan.apiNeeds = need;
        plan.apiFindings = findings.length;
        if (bumpRank(bump) < bumpRank(need)) {
          problems.push(`the API changed since ${last.version} in ways that need a ${need} release; the pending changesets bump ${bump}. For example: ${findings.filter((f) => f.bump === need).slice(0, 5).map((f) => `${f.change} ${f.package} ${f.item}`).join("; ")}`);
          checks.push({ check: "api-since-last-release", result: "fail", detail: `${findings.length} findings need ${need}, plan bumps ${bump}` });
        } else {
          checks.push({ check: "api-since-last-release", result: "pass", detail: `${findings.length} findings need ${need}; plan bumps ${bump}` });
        }
        const undeprecated = findings.filter((f) => f.change === "removed" && f.tier === "stable" && !f.deprecatedBefore);
        for (const finding of undeprecated) {
          const what = finding.entryPoint ? `${finding.item} is stable and removed, but not every item it exported was @deprecated in ${last.version}` : `${finding.package} ${finding.entry} ${finding.item} is stable and removed, but was not @deprecated in ${last.version}`;
          problems.push(`${what}: deprecate it in a minor release first (deprecation.minimumMinorReleases = ${policy.deprecation.minimumMinorReleases})`);
        }
        checks.push({ check: "deprecation-window", result: undeprecated.length ? "fail" : "pass", detail: `${findings.filter((f) => f.change === "removed" && f.tier === "stable").length} stable removals, ${undeprecated.length} without a released deprecation` });
        // The gate asks this of each change's own changesets; the release asks it again of what ships.
        const unexplained = unexplainedEvolvingBreaks(findings, valid);
        for (const finding of unexplained) problems.push(`${finding.package}: ${finding.change} ${finding.item} (${finding.entry}) breaks an evolving item since ${last.version}, and no pending changeset that names ${finding.package} has an "Upgrade:" paragraph; the release notes must say what to change`);
        checks.push({ check: "evolving-upgrade-notes", result: unexplained.length ? "fail" : "pass", detail: `${unexplained.length} package(s) with an evolving break and no Upgrade: paragraph` });
      }
    }
    if (line !== undefined) checkOlderLine(plan, policy, line, date, valid, checks, problems);
    else if (bump === "major") {
      const until = addMonths(date, policy.securityFixes.previousMajorMonths);
      plan.previousLine = { major: Number(last.version.split(".")[0]), securityFixesUntil: until };
      checks.push({ check: "security-window", result: "info", detail: `${last.version.split(".")[0]}.x gets security fixes until ${until} (${policy.securityFixes.previousMajorMonths} months after ${date})` });
    }
  }

  if (plan.kind === "next" && plan.version !== null) {
    const text = tree.read(WHATS_NEW_FILE);
    if (text !== null) {
      const { problems: wrong, detail } = checkWhatsNew(text, plan.version, valid);
      if (needsWhatsNew) problems.push(...wrong);
      checks.push({ check: "whats-new", result: wrong.length === 0 ? "pass" : needsWhatsNew ? "fail" : "info", detail });
    }
  }

  if (version !== undefined) {
    if (!isVersion(version)) problems.push(`--version ${JSON.stringify(version)} is not x.y.z`);
    else if (plan.version !== version) {
      const detail = last ? ` (${bumpBetween(last.version, version) ?? "not a single bump"} from ${last.version})` : "";
      problems.push(`the release would be built as ${version}${detail}, but the plan is ${plan.version ?? "no release"}`);
      checks.push({ check: "built-version", result: "fail", detail: `${version} != ${plan.version}` });
    } else checks.push({ check: "built-version", result: "pass", detail: version });
  }
  plan.notes = null;
  plan.fullNotes = null;
  plan.notesRelativeLinks = [];
  if (plan.version) {
    // A relative link the notes keep is a warning here, and refuses the publish (scripts/ci/publish/guard.mjs).
    const links = notesLinks(tree, `v${plan.version}`);
    const distribution = validateDistribution(readTreeJson(tree, "release/distribution.json"));
    plan.fullNotes = releaseNotes(plan, valid, changelogs, links.to, distribution);
    plan.notes = plan.fullNotes;
    if (plan.fullNotes.length > RELEASE_NOTES_MAX) {
      let form;
      for (form of NOTES_FORMS.slice(1)) {
        plan.notes = releaseNotes(plan, valid, changelogs, notesLinks(tree, `v${plan.version}`).to, distribution, { form });
        if (plan.notes.length <= RELEASE_NOTES_MAX) break;
      }
      const [long, short, room] = [plan.fullNotes.length, plan.notes.length, RELEASE_NOTES_MAX].map((count) => count.toLocaleString("en-US"));
      const fits = plan.notes.length <= RELEASE_NOTES_MAX;
      if (!fits) problems.push(`the release notes are ${short} characters in their shortest form, and the text of a GitHub release has room for ${room}: shorten the first sentences and the Upgrade paragraphs of the changesets`);
      checks.push({ check: "notes-length", result: fits ? "info" : "fail", detail: `${long} characters, over the ${room} that a GitHub release has room for; the release shows ${form === "counted" ? "a short form with only the number of the fixes" : "the short form"}, ${short}` });
    }
    plan.notesRelativeLinks = links.left;
    const warning = links.warning();
    checks.push({ check: "notes-links", result: warning ? "warn" : "info", detail: links.detail() });
    if (warning) plan.warnings.push(`notes-links: ${warning}`);
  }
  return plan;
}

// The changelog entries the notes list. A Breaking entry under Unreleased in CHANGELOG.md or in a
// package's own CHANGELOG.md counts toward the major bump with or without a changeset, and a package
// the release does not ship cannot have a changeset at all, so its own CHANGELOG.md is its only
// record. The notes copy every such entry, so nobody upgrading has to read the changelogs to find a
// break, and the plan counts every entry they copy: a release that does not bump the major fails
// while there is one to list.

/** A changeset's line in the notes. */
function changesetLine(item) {
  return `- ${item.summary} (${Object.keys(item.packages).sort().join(", ")})${item.upgrade ? ` Upgrade: ${item.upgrade}` : ""}`;
}

/** Text compared for a duplicate: HTML comments dropped and white space collapsed. */
const plainText = (text) => text.replace(/<!--[\s\S]*?-->/g, " ").replace(/\s+/g, " ").trim();

/**
 * `changelogs` without the entries a Breaking changeset already says. An entry is a duplicate only
 * when its text (list marker, HTML comments and line breaks aside) is a Breaking changeset's summary,
 * or the summary followed by its `Upgrade:` paragraph, with or without the word `Upgrade:`. An entry
 * with the text of a changeset of another section (Fixed, Added, ...) stays: that changeset is listed
 * under its own section, and the break must be under Breaking. An entry that says a Breaking
 * changeset's change in other words is listed beside it: a looser match could drop a break.
 */
function uncoveredBreaking(changelogs, breaking) {
  const said = new Set(breaking.flatMap(({ summary, upgrade }) => (upgrade ? [summary, `${summary} ${upgrade}`, `${summary} Upgrade: ${upgrade}`] : [summary])).map(plainText));
  return changelogs.map((group) => ({ ...group, entries: group.entries.filter((entry) => !said.has(plainText(entry.text.slice(2)))) })).filter((group) => group.entries.length);
}

/** One changelog's lines: `### <changelog>`, then its entries as written (links through `link`), each under its `#### ` topic. */
function groupLines(group, link, names) {
  const source = `${group.title} Unreleased Breaking`;
  const lines = [`### ${names.map(group.title, source)}`, ""];
  let topic = null;
  for (const entry of group.entries) {
    if (entry.topic !== null && entry.topic !== topic) lines.push(...(lines.at(-1) === "" ? [] : [""]), `#### ${names.map(entry.topic, source)}`, "");
    topic = entry.topic;
    lines.push(absoluteLinks(names.map(entry.text, `${source}: ${entry.first ?? entry.text.split("\n", 1)[0]}`), group.dir, link));
  }
  return [...lines, ""];
}

/** `text` with fenced code, code spans and HTML comments blanked to NULs (same length), so no link is read in them. */
function maskCode(text) {
  const blank = (part) => part.replace(/[^\n]/g, "\0");
  const lines = text.split("\n");
  const fenced = fencedLines(lines);
  return lines.map((line, index) => (fenced[index] ? blank(line) : line)).join("\n").replace(/<!--[\s\S]*?-->/g, blank).replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, blank);
}

// An inline link or image `[text](target ...)` (group 2), or a reference definition `[label]: target` (group 4).
const LINK = /(!?)\[(?:[^[\]]|\[[^[\]]*\])*\]\(\s*(<[^<>\n]*>|[^\s()<>]+(?:\([^\s()<>]*\)[^\s()<>]*)*)|^([ \t]*\[[^\]\n]+\]:[ \t]*)(<[^<>\n]*>|\S+)/gm;

/**
 * `text` with the target of each relative Markdown link (inline, image or reference definition)
 * replaced by `link(target, dir, image)`, the link as written in a file in `dir`; a null answer
 * leaves it as written. An absolute target (a scheme, `//` or `/`), an anchor alone, and anything in
 * fenced code, a code span or an HTML comment are never passed.
 */
function absoluteLinks(text, dir, link) {
  if (!link) return text;
  const masked = maskCode(text);
  let out = "";
  let from = 0;
  for (const match of masked.matchAll(LINK)) {
    const written = match[2] ?? match[4];
    const start = match.index + match[0].length - written.length;
    const angle = written.startsWith("<");
    const target = text.slice(start + (angle ? 1 : 0), start + written.length - (angle ? 1 : 0));
    if (written.includes("\0") || !target || /^(?:#|\/|[a-z][a-z0-9+.-]*:)/i.test(target)) continue;
    const url = link(target, dir, match[1] === "!");
    if (url === null) continue;
    out += text.slice(from, start) + (angle ? `<${url}>` : url);
    from = start + written.length;
  }
  return out + text.slice(from);
}

/**
 * Where the notes' relative links point: the public repository the release is published from,
 * `publish.repository` in `.github/workflow-policy.json` (publish.yml runs only there, on the tag
 * `v<version>`, which is `tag`), at `https://github.com/<repository>/blob/<tag>/<path>` (`tree/` for
 * a directory, `raw/` for an image). A link in a changeset (written for the root changelog) or in
 * CHANGELOG.md is read from the repository root, one in `packages/<dir>/CHANGELOG.md` from that
 * directory, as GitHub reads it there. `to` leaves a link as written (null) when no public repository
 * is named yet, or when the link leaves the repository, and adds it to `left`; `detail()` says how
 * many links went each way, and `warning()`, while `left` holds any, why they stay relative.
 */
function notesLinks(tree, tag) {
  let repository = null;
  let unread = null;
  try {
    repository = JSON.parse(tree.read(".github/workflow-policy.json") ?? "{}")?.publish?.repository ?? null;
  } catch (error) {
    unread = error.message;
  }
  if (repository !== null && !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(String(repository))) [unread, repository] = [`publish.repository ${JSON.stringify(repository)} is not <owner>/<name>`, null];
  const base = repository === null ? null : `https://github.com/${repository}`;
  const counts = { made: 0, kept: 0, outside: 0 };
  const left = [];
  const isDirectory = (file) => {
    try {
      return file === "." || tree.list(file).some((listed) => listed.startsWith(`${file}/`));
    } catch {
      return false;
    }
  };
  const to = (target, dir, image) => {
    const at = target.search(/[?#]/);
    const file = path.posix.normalize(path.posix.join(dir || ".", at === -1 ? target : target.slice(0, at))).replace(/\/+$/, "") || ".";
    const way = file === ".." || file.startsWith("../") ? "outside" : base === null ? "kept" : "made";
    counts[way] += 1;
    if (way !== "made") {
      left.push(target);
      return null;
    }
    const kind = image ? "raw" : isDirectory(file) ? "tree" : "blob";
    return `${base}/${kind}/${tag}${file === "." ? "" : `/${file.replace(/ /g, "%20")}`}${at === -1 ? "" : target.slice(at)}`;
  };
  const links = (count) => `${count} relative link${count === 1 ? "" : "s"}`;
  const detail = () => {
    const total = counts.made + counts.kept + counts.outside;
    if (!total) return "the notes hold no relative link";
    if (base === null) {
      const why = unread === null ? "names no publish.repository, the public repository the release is tagged in" : `cannot be read for publish.repository (${unread})`;
      return `${links(total)} ${total === 1 ? "is" : "are"} left as written: .github/workflow-policy.json ${why}`;
    }
    const outside = counts.outside ? `; ${counts.outside} ${counts.outside === 1 ? "leaves" : "leave"} the repository and ${counts.outside === 1 ? "is" : "are"} left as written` : "";
    return `${links(counts.made)} point${counts.made === 1 ? "s" : ""} into ${base} at the tag ${tag}${outside}`;
  };
  const warning = () => {
    if (!left.length) return null;
    const also = counts.outside ? ` (${counts.outside} of them also ${counts.outside === 1 ? "leaves" : "leave"} the repository)` : "";
    const why = base !== null ? `${left.length === 1 ? "it leaves" : "they leave"} the repository` : unread === null ? `publish.repository is unset in .github/workflow-policy.json${also}` : `.github/workflow-policy.json cannot be read for publish.repository (${unread})${also}`;
    return `the notes keep ${links(left.length)} because ${why}, and the publish refuses notes that hold one (scripts/ci/publish/guard.mjs): ${left.slice(0, 3).join(", ")}${left.length > 3 ? ` and ${left.length - 3} more` : ""}`;
  };
  return { to, detail, warning, left };
}

/**
 * The Breaking entries under a changelog's `## Unreleased` (or Keep a Changelog's `## [Unreleased]`).
 * Share the counted entries' boundaries and fence handling, retaining the original `text`,
 * diagnostic `first` line and `#### ` topic alongside each complete `body`.
 */
function unreleasedBreaking(text, headings = PACKAGE_HEADINGS) {
  return changelogEntryRecords(text, { headings }).entries;
}

/** `entries` split by complete body identity; each of `bodies` claims one entry. */
function byEntryBody(entries, bodies) {
  const left = [...bodies];
  const listed = [];
  const rest = [];
  for (const entry of entries) {
    const index = left.indexOf(entry.body);
    if (index === -1) rest.push(entry);
    else {
      left.splice(index, 1);
      listed.push(entry);
    }
  }
  return { listed, rest };
}

/** The `name` in `packages/<dir>/package.json` of `tree`, or null. */
function packageName(tree, dir) {
  try {
    const name = JSON.parse(tree.read(`packages/${dir}/package.json`) ?? "null")?.name;
    return typeof name === "string" ? name : null;
  } catch {
    return null;
  }
}

/** The Unreleased headings a package's CHANGELOG.md may use; CHANGELOG.md uses `## Unreleased`. */
const PACKAGE_HEADINGS = ["Unreleased", "[Unreleased]"];

/**
 * The Unreleased Breaking entries the notes list and the plan counts, one group per changelog:
 * CHANGELOG.md first, then each `packages/<dir>/CHANGELOG.md` in directory order, whether or not the
 * release ships that package. With `shippedAt` (a `--line` plan: the line's newest release commit),
 * each entry its changelog already held under Unreleased at that commit is left out once, as
 * lib/release-line.mjs does for root counts. Keep the surviving records, not just their bodies:
 * duplicate bodies may carry different topics. What a changelog writes in a form the reading
 * passes over (lib/changelog.mjs changelogFormatProblems) goes to `problems`. `packageEntries` names
 * each package entry for the breaking-bumps-major check: `<package> (<path>) Unreleased Breaking: <first line>`.
 */
function changelogBreaking(tree, { shippedAt = null, problems = [] } = {}) {
  const groups = [];
  const rootText = tree.read("CHANGELOG.md");
  if (rootText !== null) {
    problems.push(...changelogFormatProblems(rootText));
    const entries = unreleasedBreaking(rootText, ["Unreleased"]);
    const then = shippedAt ? readFileAt(tree.root, shippedAt, "CHANGELOG.md") : null;
    groups.push({ title: "CHANGELOG.md", dir: "", entries: then === null ? entries : byEntryBody(entries, unreleasedBreaking(then, ["Unreleased"]).map((e) => e.body)).rest });
  }
  for (const dir of [...new Set(tree.list("packages").map((file) => file.split("/")[1]))].sort()) {
    const file = `packages/${dir}/CHANGELOG.md`;
    const text = tree.read(file);
    if (text === null) continue;
    problems.push(...changelogFormatProblems(text, { file, headings: PACKAGE_HEADINGS }));
    const then = shippedAt ? readFileAt(tree.root, shippedAt, file) : null;
    const entries = unreleasedBreaking(text);
    const name = packageName(tree, dir);
    groups.push({ title: name ? `${name} (${file})` : file, dir: `packages/${dir}`, entries: then === null ? entries : byEntryBody(entries, unreleasedBreaking(then).map((e) => e.body)).rest });
  }
  const listed = groups.filter((group) => group.entries.length);
  return { groups: listed, packageEntries: listed.filter((group) => group.dir).flatMap((group) => group.entries.map((entry) => `${group.title} Unreleased Breaking: ${entry.first.slice(0, 100)}`)) };
}

function main() {
  const { values } = parseArgs({ options: { version: { type: "string" }, line: { type: "string" }, "needs-whats-new": { type: "boolean" }, "record-from": { type: "string" }, date: { type: "string" }, json: { type: "string" }, notes: { type: "string" }, "full-notes": { type: "string" }, root: { type: "string" } } });
  let plan;
  try {
    plan = planRelease({ root: values.root ? path.resolve(values.root) : REPO_ROOT, version: values.version, line: values.line || undefined, needsWhatsNew: values["needs-whats-new"] ?? isReleasePullRequest(process.env), recordFrom: values["record-from"] || undefined, date: values.date });
  } catch (error) {
    process.stderr.write(`release-plan: ${error.message}\n`);
    process.exit(2);
  }
  if (values.json) writeFileSync(values.json, `${JSON.stringify(plan, null, 2)}\n`);
  if (values.notes && plan.notes) writeFileSync(values.notes, plan.notes);
  if (values["full-notes"] && plan.fullNotes) writeFileSync(values["full-notes"], plan.fullNotes);
  process.stdout.write(`release-plan [${plan.kind}${plan.line ? ` ${plan.line}.x` : ""}]: last ${plan.last ?? "none"} -> ${plan.version ?? "no release"} (${plan.bump}); ${plan.changesets} pending changeset(s), ${plan.breakingChangesets} Breaking; ${plan.changelogBreakingEntries} Breaking entries under Unreleased in CHANGELOG.md and ${plan.packageChangelogBreakingEntries} in package changelogs\n`);
  for (const check of plan.checks) process.stdout.write(`  ${check.check}: ${check.result} (${check.detail})\n`);
  for (const warning of plan.warnings) process.stdout.write(`WARN ${warning}\n`);
  for (const problem of plan.problems) process.stdout.write(`FAIL ${problem}\n`);
  process.exit(plan.problems.length ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
