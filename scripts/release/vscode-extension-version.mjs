#!/usr/bin/env node
// Gives the packaged VS Code extension the version of the release it belongs to.
//
// Every manifest in the source holds the version of the newest recorded release. A release is built from a commit
// whose changesets are still pending, so without this the .vsix would carry the version before it. vsce runs this
// as `vscode:prepublish` (integrations/vscode/package.json) and reads the manifest again afterwards.
//
// It writes only in a GitHub Actions run: a package made in a developer's checkout leaves the manifest as it is.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readChangesets } from "../version-policy/lib/changesets.mjs";
import { REPO_ROOT, VERSION_POLICY_FILE } from "../version-policy/lib/policy.mjs";
import { latestRelease } from "../version-policy/lib/release-history.mjs";
import { bumpVersion, maxBump } from "../version-policy/lib/semver.mjs";
import { readTreeJson, workingTree } from "../version-policy/lib/tree.mjs";

const MANIFEST = "integrations/vscode/package.json";

function stayOnMinorLine(policy, last) {
  const decision = policy?.ownerDecisions?.stayOnMinorLine;
  if (!decision || !last || typeof decision.line !== "string" || typeof last.version !== "string") {
    return false;
  }
  return decision.line === last.version.split(".").slice(0, 2).join(".");
}

function lowerMinorBump(bump, active) {
  return active && bump === "minor" ? "patch" : bump;
}

/**
 * The version a release of the checkout at `root` has: the newest recorded release, raised by the pending
 * changesets, as release-plan.mjs plans it (including ownerDecisions.stayOnMinorLine). That plan also reads the
 * last release's commit, which the shallow checkout of a publish job lacks. With nothing pending it is the
 * version the source holds.
 */
export function versionToRelease(root = REPO_ROOT) {
  const tree = workingTree(root);
  const policy = readTreeJson(tree, VERSION_POLICY_FILE);
  const last = latestRelease(policy);
  const valid = readChangesets(tree).filter((changeset) => changeset.errors.length === 0);
  const requestedBump = maxBump(valid.flatMap((changeset) => Object.values(changeset.packages)));
  const bump = lowerMinorBump(requestedBump, stayOnMinorLine(policy, last));
  if (!last || bump === "none") return readTreeJson(tree, "package.json").version;
  return bumpVersion(last.version, bump);
}

/** Writes that version into the extension's manifest under `root`, and returns it. */
export function writeExtensionVersion(root = REPO_ROOT) {
  const file = path.join(root, MANIFEST);
  const version = versionToRelease(root);
  const manifest = { ...JSON.parse(readFileSync(file, "utf8")), version };
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  return version;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.env.GITHUB_ACTIONS === "true")
    console.log(`omega-vscode: packaged as ${writeExtensionVersion()}`);
  else console.log(`omega-vscode: not a release run, ${MANIFEST} keeps its version`);
}
