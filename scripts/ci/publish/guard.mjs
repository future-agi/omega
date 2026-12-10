#!/usr/bin/env node
// The first job of publish.yml: refuse every run that is not the owner's release dispatch.
//
//   node scripts/ci/publish/guard.mjs --version <x.y.z> --registries npm
//
// Reads GitHub's own run variables (GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_SHA, GITHUB_REPOSITORY) and
// REPOSITORY_PRIVATE (github.event.repository.private, passed through env:). A run passes only when it
// was dispatched by hand, on the tag v<version>, whose commit is the commit being built, in the
// canonical public repository the policy names, and when the release notes of this checkout (the
// release dry-run's, scripts/version-policy/release-plan.mjs) hold no relative link. Writes `npm=`
// to GITHUB_OUTPUT. Exit 0 pass; 1 refused (each reason is printed); 2 usage, an unreadable
// policy, or notes that cannot be planned.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { planRelease } from "../../version-policy/release-plan.mjs";
import { loadPublishPolicy, parseFlags } from "./lib.mjs";

export const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const REGISTRIES = { npm: { npm: true } };

/**
 * Every reason this run may not publish; empty means it may. Pure: `env` is the process environment,
 * `tagCommit(tag)` resolves a tag to its commit (null when absent), `notesLinks` the relative link
 * targets the release notes keep (the plan's `notesRelativeLinks`): a relative link in published notes
 * resolves nowhere, so a release whose notes hold one does not publish.
 */
export function refusals({ version, registries, env, policy, tagCommit, notesLinks = [] }) {
  const reasons = [];
  if (!SEMVER.test(version ?? "")) reasons.push(`version ${JSON.stringify(version)} is not x.y.z`);
  if (!Object.hasOwn(REGISTRIES, registries)) reasons.push(`registries must be one of ${Object.keys(REGISTRIES).join(", ")}`);
  if (env.GITHUB_EVENT_NAME !== "workflow_dispatch") reasons.push(`the run was started by ${env.GITHUB_EVENT_NAME || "nothing"}, not dispatched by hand`);
  const tag = `v${version}`;
  if (env.GITHUB_REF !== `refs/tags/${tag}`) reasons.push(`the run is on ${env.GITHUB_REF || "no ref"}; dispatch it on the tag ${tag}`);
  const commit = SEMVER.test(version ?? "") ? tagCommit(tag) : null;
  if (!commit) reasons.push(`the tag ${tag} does not exist here`);
  else if (commit !== env.GITHUB_SHA) reasons.push(`the tag ${tag} names ${commit}, not the commit being built (${env.GITHUB_SHA})`);
  if (!policy.publish.repository) reasons.push("the policy names no canonical public repository yet (.github/workflow-policy.json publish.repository)");
  else if (env.GITHUB_REPOSITORY !== policy.publish.repository) reasons.push(`this is ${env.GITHUB_REPOSITORY}, not ${policy.publish.repository}`);
  if (env.REPOSITORY_PRIVATE !== "false") reasons.push("the repository is not public: npm provenance names a public source");
  const links = notesLinks.length;
  if (links > 0) reasons.push(`the release notes hold ${links} relative link${links === 1 ? "" : "s"} (${notesLinks.slice(0, 3).join(", ")}${links > 3 ? ` and ${links - 3} more` : ""}), which resolve only inside this repository; the release dry-run points them at the tag ${tag} once publish.repository is set, and its notes-links warning names any it cannot (scripts/version-policy/release-plan.mjs)`);
  return reasons;
}

/** The relative link targets the release dry-run's notes keep, planned at the checkout `root` with `--version <version>`. */
export function notesLinksAt(root, version) {
  try {
    return planRelease({ root, version }).notesRelativeLinks;
  } catch (error) {
    throw new Error(`the release notes cannot be planned: ${error.message}`);
  }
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

function main() {
  let flags;
  let policy;
  let notesLinks;
  try {
    flags = parseFlags(process.argv.slice(2), ["version", "registries"]);
    policy = loadPublishPolicy();
    notesLinks = notesLinksAt(process.cwd(), flags.version);
  } catch (error) {
    console.error(`publish guard: ${error.message}`);
    process.exit(2);
  }
  const reasons = refusals({ version: flags.version, registries: flags.registries, env: process.env, policy, tagCommit: tagCommitIn(process.cwd()), notesLinks });
  if (reasons.length > 0) {
    for (const reason of reasons) console.error(`publish guard: refused: ${reason}`);
    process.exit(1);
  }
  const chosen = REGISTRIES[flags.registries];
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `npm=${chosen.npm}\n`);
  console.log(`publish guard: v${flags.version} on ${process.env.GITHUB_SHA} in ${process.env.GITHUB_REPOSITORY} may go to ${flags.registries}, once the owner approves each environment`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
