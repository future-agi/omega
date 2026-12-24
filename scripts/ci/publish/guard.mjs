#!/usr/bin/env node
// The first job of publish.yml: refuse every run that is not either the owner's release dispatch
// on a v<version> tag or a push to the canonical public repository's release branch (main).
//
//   node scripts/ci/publish/guard.mjs --version <x.y.z> --registries npm
//
// Reads GitHub's own run variables (GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_SHA, GITHUB_REPOSITORY) and
// REPOSITORY_PRIVATE (github.event.repository.private, passed through env:).
// - On workflow_dispatch: passes only on tag v<version> whose commit is GITHUB_SHA, and only when the
//   release dry-run of that checkout plans this version (its x.y.z, for an x.y.z-rc.N) and finds
//   nothing the policy refuses, so a hand run never publishes a version the changesets do not plan.
// - On push to refs/heads/<releaseBranch>: skips cleanly (should_release=false) if HEAD already has
//   a v* tag or commit message contains [skip release]. Otherwise the version is the release
//   dry-run's plan (scripts/version-policy/release-plan.mjs: the recorded last release, the pending
//   changesets, Breaking entries): a plan with problems refuses, a plan with nothing to release
//   (bump none) skips cleanly, and a planned version enables npm, ghcr, pypi-client and github-release.
//   The tag v<version> is the version's reservation (publish.yml reserve-tag creates it before any
//   publish job), so a version that is already tagged refuses until the release is recorded.
// - On either path: a version whose major is above MAX_MAJOR refuses (Omega stays on 1.x), and so does a release
//   that picks a model its vendor ended or ends within 60 days (scripts/release/default-models.mjs). A dispatch
//   counts those days from its tagged commit: a tag cannot be corrected, and a release that stopped half way is
//   finished by dispatching its tag again. What the date has changed since then is printed as a warning.
// Writes outputs to GITHUB_OUTPUT. Exit 0 pass (or clean skip); 1 refused; 2 usage/unreadable policy.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDefaultModels, releaseRefusals } from "../../release/default-models.mjs";
import { checkNewerDefaults } from "../../release/newer-default-models.mjs";
import { planRelease } from "../../version-policy/release-plan.mjs";
import { loadPublishPolicy, parseFlags } from "./lib.mjs";

export const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const REGISTRIES = { npm: { npm: true } };

/**
 * The highest major a release may have. Omega stays on 1.x: a plan or a dispatch for 2.0.0 or later
 * refuses, so a major changeset never publishes a new major by itself. Raising it is a deliberate edit.
 */
export const MAX_MAJOR = 1;

/**
 * What a push to the release branch releases, decided by the release dry-run's plan (E17) alone. Pure.
 * Returns { refuse: [reasons] } when the plan has problems (a Breaking entry in a non-major release,
 * an API change the bump does not cover, a malformed changeset, ...), { skip: reason } when it plans no
 * release, or { version, notesLinks } for the planned version.
 */
export function pushRelease(plan) {
  if ((plan?.problems ?? []).length > 0) return { refuse: plan.problems.map((problem) => `the release plan fails: ${problem}`) };
  if (!plan?.version || plan.bump === "none") return { skip: `the release plan has nothing to release (bump ${plan?.bump ?? "none"})` };
  return { version: plan.version, notesLinks: plan.notesRelativeLinks ?? [] };
}

/** Whether a push-to-main run should skip releasing cleanly without failing the workflow. */
export function shouldSkipPushRelease({ headTags = [], commitMessage = "" } = {}) {
  const versionTags = headTags.map((t) => String(t).trim()).filter((t) => /^v\d/.test(t));
  if (versionTags.length > 0) {
    return { skip: true, reason: `HEAD already has release tag ${versionTags[0]}` };
  }
  if (/\[skip release\]/i.test(commitMessage)) {
    return { skip: true, reason: "commit message contains [skip release]" };
  }
  return { skip: false, reason: null };
}

/**
 * Every reason this run may not publish; empty means it may. Pure: `env` is the process environment,
 * `tagCommit(tag)` resolves a tag to its commit (null when absent), `notesLinks` the relative link
 * targets the release notes keep (the plan's `notesRelativeLinks`): a relative link in published notes
 * resolves nowhere, so a release whose notes hold one does not publish. `planProblems` are the problems
 * the release dry-run finds for a dispatched version (releasePlanAt), each one a refusal.
 */
export function refusals({ version, registries, env, policy, tagCommit, notesLinks = [], planProblems = [] }) {
  const reasons = [];
  if (!SEMVER.test(version ?? "")) reasons.push(`version ${JSON.stringify(version)} is not x.y.z`);
  else if (Number(version.split(".")[0]) > MAX_MAJOR) reasons.push(`version ${version} is a new major, and Omega stays on ${MAX_MAJOR}.x: no ${version.split(".")[0]}.x release publishes while MAX_MAJOR in scripts/ci/publish/guard.mjs is ${MAX_MAJOR} (\`pnpm release:plan\` names the pending changesets and API changes that plan the major)`);
  if (/^0\.0\.0(?:-|$)/.test(version ?? "") || /-(?:stage|staging|test|atest|dev)(?:[.-]|$)/i.test(version ?? "")) {
    reasons.push(`version ${JSON.stringify(version)} is a staging/rehearsal version and may never be published to public registries; use publish_private_staging or local loopback staging instead`);
  }
  if (!Object.hasOwn(REGISTRIES, registries)) reasons.push(`registries must be one of ${Object.keys(REGISTRIES).join(", ")}`);
  const event = env.GITHUB_EVENT_NAME;
  const tag = `v${version}`;
  const releaseBranch = policy.publish.releaseBranch;
  if (event === "workflow_dispatch") {
    if (env.GITHUB_REF !== `refs/tags/${tag}`) reasons.push(`the run is on ${env.GITHUB_REF || "no ref"}; dispatch it on the tag ${tag}`);
    const commit = SEMVER.test(version ?? "") ? tagCommit(tag) : null;
    if (!commit) reasons.push(`the tag ${tag} does not exist here`);
    else if (commit !== env.GITHUB_SHA) reasons.push(`the tag ${tag} names ${commit}, not the commit being built (${env.GITHUB_SHA})`);
  } else if (event === "push") {
    if (!releaseBranch) {
      reasons.push("the policy names no release branch for push releases (.github/workflow-policy.json publish.releaseBranch)");
    } else if (env.GITHUB_REF !== `refs/heads/${releaseBranch}`) {
      reasons.push(`the run is on ${env.GITHUB_REF || "no ref"}; push releases run only on refs/heads/${releaseBranch}`);
    }
    const existing = SEMVER.test(version ?? "") && tagCommit ? tagCommit(tag) : null;
    if (existing) reasons.push(`the tag ${tag} already exists on ${existing}: the planned version is taken; record that release in release/version-policy.json and ship its changesets before the next push release`);
  } else {
    reasons.push(`the run was started by ${event || "nothing"}, not workflow_dispatch or push to ${releaseBranch ?? "main"}`);
  }
  if (!policy.publish.repository) reasons.push("the policy names no canonical public repository yet (.github/workflow-policy.json publish.repository)");
  else if (env.GITHUB_REPOSITORY !== policy.publish.repository) reasons.push(`this is ${env.GITHUB_REPOSITORY}, not ${policy.publish.repository}`);
  if (env.REPOSITORY_PRIVATE !== "false") reasons.push("the repository is not public: npm provenance names a public source");
  // A dispatch publishes only the version the release dry-run plans from the recorded releases and
  // the pending changesets (release/version-policy.json, .changeset/): a tag that disagrees refuses.
  for (const problem of planProblems) reasons.push(`the release dry-run at this checkout refuses ${tag}: ${problem}`);
  const links = notesLinks.length;
  if (links > 0) reasons.push(`the release notes hold ${links} relative link${links === 1 ? "" : "s"} (${notesLinks.slice(0, 3).join(", ")}${links > 3 ? ` and ${links - 3} more` : ""}), which resolve only inside this repository; the release dry-run points them at the tag ${tag} once publish.repository is set, and its notes-links warning names any it cannot (scripts/version-policy/release-plan.mjs)`);
  return reasons;
}

/** The core x.y.z of a version: a pre-release x.y.z-rc.N is planned as the release it stages. */
export function plannedVersionOf(version) {
  return String(version ?? "").replace(/-[0-9A-Za-z.-]+$/, "");
}

/**
 * The release dry-run at the checkout `root` for a dispatched `version`: the relative link targets
 * its notes keep, and every problem it finds (a version other than the planned one among them).
 */
export function releasePlanAt(root, version) {
  let plan;
  try {
    plan = planRelease({ root, version: plannedVersionOf(version) });
  } catch (error) {
    throw new Error(`the release notes cannot be planned: ${error.message}`);
  }
  return { notesLinks: plan.notesRelativeLinks, planProblems: [...plan.problems] };
}

function tagCommitIn(cwd) {
  return (tag) => {
    try {
      return execFileSync("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`], { cwd, encoding: "utf8" }).trim() || null;
    } catch {
      return null;
    }
  };
}

function gitLines(cwd, args) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8" }).split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

/** The day (YYYY-MM-DD, UTC) of the commit a dispatched tag names; undefined, which means today, when there is none. */
function taggedDay(cwd, version) {
  const commit = SEMVER.test(version) ? tagCommitIn(cwd)(`v${version}`) : null;
  const [seconds] = commit === null ? [] : gitLines(cwd, ["log", "-1", "--format=%ct", commit]);
  return seconds === undefined ? undefined : new Date(Number(seconds) * 1000).toISOString().slice(0, 10);
}

function writeOutputs(entries) {
  if (!process.env.GITHUB_OUTPUT) return;
  const body = Object.entries(entries).map(([k, v]) => `${k}=${v}\n`).join("");
  appendFileSync(process.env.GITHUB_OUTPUT, body);
}

const SKIPPED = {
  should_release: "false",
  version: "",
  npm: "false",
  publish_npm: "false",
  publish_pypi_client: "false",
  publish_ghcr: "false",
  publish_github_release: "false",
  publish_vscode: "false",
  auto_tag: "false",
};

function main() {
  let flags;
  let policy;
  try {
    flags = parseFlags(process.argv.slice(2), [], ["version", "registries"]);
    policy = loadPublishPolicy();
  } catch (error) {
    console.error(`publish guard: ${error.message}`);
    process.exit(2);
  }

  const isPush = process.env.GITHUB_EVENT_NAME === "push";
  let version = flags.version ?? "";
  let registries = flags.registries ?? "";
  let planned = null;

  if (isPush) {
    const headTags = gitLines(process.cwd(), ["tag", "--points-at", "HEAD", "--list", "v*"]);
    const commitMessage = gitLines(process.cwd(), ["log", "-1", "--format=%B", "HEAD"]).join("\n");
    const skipCheck = shouldSkipPushRelease({ headTags, commitMessage });
    if (skipCheck.skip) {
      writeOutputs(SKIPPED);
      console.log(`publish guard: skipped push release (${skipCheck.reason})`);
      return;
    }
    let plan;
    try {
      plan = planRelease({ root: process.cwd() });
    } catch (error) {
      console.error(`publish guard: the release cannot be planned: ${error.message}`);
      process.exit(2);
    }
    const decision = pushRelease(plan);
    if (decision.refuse) {
      for (const reason of decision.refuse) console.error(`publish guard: refused: ${reason}`);
      process.exit(1);
    }
    if (decision.skip) {
      writeOutputs(SKIPPED);
      console.log(`publish guard: skipped push release (${decision.skip})`);
      return;
    }
    if (version && version !== decision.version) {
      console.error(`publish guard: refused: --version ${version} is not the planned version ${decision.version}`);
      process.exit(1);
    }
    version = decision.version;
    planned = decision.notesLinks;
    if (!registries) registries = "npm";
  }

  let notesLinks = planned;
  let planProblems = [];
  if (notesLinks === null) {
    try {
      ({ notesLinks, planProblems } = releasePlanAt(process.cwd(), version));
    } catch (error) {
      console.error(`publish guard: ${error.message}`);
      process.exit(2);
    }
  }

  const reasons = refusals({ version, registries, env: process.env, policy, tagCommit: tagCommitIn(process.cwd()), notesLinks, planProblems });
  const models = checkDefaultModels(process.cwd(), isPush ? undefined : taggedDay(process.cwd(), version));
  reasons.push(...releaseRefusals(models));
  if (!isPush) {
    const refused = new Set(models.filter((item) => !item.accepted).map((item) => item.model));
    const since = checkDefaultModels(process.cwd()).filter((item) => !refused.has(item.model));
    for (const text of releaseRefusals(since)) console.log(`::warning::${text}`);
  }
  if (reasons.length > 0) {
    for (const reason of reasons) console.error(`publish guard: refused: ${reason}`);
    process.exit(1);
  }

  // A warning only: a newer model never holds a release back.
  for (const text of checkNewerDefaults(process.cwd())?.warnings ?? []) console.log(`::warning::${text}`);

  const chosen = REGISTRIES[registries];
  writeOutputs({
    should_release: "true",
    version,
    npm: String(chosen.npm),
    publish_npm: isPush ? "true" : String(process.env.INPUT_PUBLISH_NPM === "true"),
    publish_pypi_client: isPush ? "true" : String(process.env.INPUT_PUBLISH_PYPI_CLIENT === "true"),
    publish_ghcr: isPush ? "true" : String(process.env.INPUT_PUBLISH_GHCR === "true"),
    publish_github_release: isPush ? "true" : String(process.env.INPUT_PUBLISH_GITHUB_RELEASE === "true"),
    publish_vscode: isPush ? "false" : String(process.env.INPUT_PUBLISH_VSCODE === "true"),
    auto_tag: isPush ? "true" : "false",
  });
  console.log(`publish guard: v${version} on ${process.env.GITHUB_SHA} in ${process.env.GITHUB_REPOSITORY} may go to ${registries}${isPush ? " (push to the release branch: the planned version, tag reserved by reserve-tag)" : " once each environment's protection passes verify-approval"}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
