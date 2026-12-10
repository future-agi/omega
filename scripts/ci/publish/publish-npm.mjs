#!/usr/bin/env node
// The npm step of publish.yml's publish-npm job, after verify-approval.mjs passed: publish each
// tarball of the plan, in the plan's order, with npm trusted publishing and provenance.
//
//   node scripts/ci/publish/publish-npm.mjs --plan <plan.json> --release <dir>
//
// No registry token exists anywhere: the npm CLI (pinned in scripts/ci/publish/package-lock.json,
// 11.21.2; trusted publishing needs 11.5.1 or later) exchanges the job's OIDC token for a
// short-lived publish credential, and npm.com accepts it only for the trusted publisher the owner
// registered (this repository, publish.yml, environment npm-publish). The script refuses when a
// long-lived token is in the environment or when the job has no OIDC endpoint. A version already
// on npm with the plan's integrity is skipped (a re-run after a partial publish); with any other
// integrity it is refused. npm has no pending trusted publisher: one can be added only to a package
// that exists, so before publishing anything the script refuses when a package of the plan is not on
// npm yet, naming the owner's one-time bootstrap (docs/maintainers/CI-SECURITY.md, owner step 4).
// Exit 0 all published; 1 refused or a publish failed; 2 usage.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFlags, REPO_ROOT, sha256File } from "./lib.mjs";
import { PUBLIC_NPM_REGISTRY } from "./plan.mjs";

export const NPM_CLI = join(REPO_ROOT, "scripts", "ci", "publish", "node_modules", "npm", "bin", "npm-cli.js");
export const NPM_VERSION = "11.21.2";
const TOKEN_VARIABLES = ["NODE_AUTH_TOKEN", "NPM_TOKEN", "NPM_CONFIG__AUTH", "NPM_CONFIG__AUTHTOKEN", "npm_config__auth", "npm_config__authToken"];

/** Reasons this environment may not publish. Pure. */
export function environmentRefusals(env) {
  const reasons = [];
  const tokens = TOKEN_VARIABLES.filter((name) => env[name]);
  if (tokens.length > 0) reasons.push(`${tokens.join(", ")} is set: publishing uses trusted publishing only, never a stored token`);
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) reasons.push("this job has no OIDC endpoint (id-token: write), so trusted publishing cannot authenticate");
  return reasons;
}

/**
 * The plan's packages that do not exist on npm yet. `view(name)` returns `{ status, stderr }` of
 * `npm view <name> name`; an answer that is neither found nor E404 throws (fail closed). Pure.
 */
export function missingPackages(names, view) {
  const missing = [];
  for (const name of [...new Set(names)]) {
    const result = view(name);
    if (result.status === 0) continue;
    if (/E404|404 Not Found/.test(result.stderr ?? "")) missing.push(name);
    else throw new Error(`could not tell whether ${name} exists on npm: ${String(result.stderr ?? "").trim().split("\n").pop()}`);
  }
  return missing;
}

function npm(args, { env }) {
  return spawnSync(process.execPath, [NPM_CLI, ...args], { encoding: "utf8", env });
}

function main() {
  let flags;
  try {
    flags = parseFlags(process.argv.slice(2), ["plan", "release"]);
  } catch (error) {
    console.error(`publish-npm: ${error.message}`);
    process.exit(2);
  }
  const refusals = environmentRefusals(process.env);
  if (refusals.length > 0) {
    for (const reason of refusals) console.error(`publish-npm: refused: ${reason}`);
    process.exit(1);
  }
  const plan = JSON.parse(readFileSync(resolve(flags.plan), "utf8"));
  const home = mkdtempSync(join(tmpdir(), "omega-publish-npm-"));
  const userconfig = join(home, "npmrc");
  writeFileSync(userconfig, `registry=${PUBLIC_NPM_REGISTRY}\n`);
  const env = { PATH: process.env.PATH, HOME: home, npm_config_userconfig: userconfig, npm_config_globalconfig: join(home, "global-npmrc"), npm_config_cache: join(home, "cache"), npm_config_update_notifier: "false" };
  // npm builds the provenance statement from the runner's own variables (GITHUB_REPOSITORY_ID,
  // GITHUB_WORKFLOW_SHA, GITHUB_ACTOR_ID, RUNNER_ENVIRONMENT and more), so every GITHUB_*, RUNNER_* and
  // ACTIONS_* variable passes through; environmentRefusals above already refused any registry token.
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(GITHUB|RUNNER|ACTIONS)_/.test(name) && value && !["GITHUB_TOKEN", "ACTIONS_RUNTIME_TOKEN"].includes(name)) env[name] = value;
  }
  try {
    const version = execFileSync(process.execPath, [NPM_CLI, "--version"], { encoding: "utf8", env }).trim();
    if (version !== NPM_VERSION) throw new Error(`the pinned npm CLI is ${version}, not ${NPM_VERSION} (run npm ci --ignore-scripts --prefix scripts/ci/publish)`);
    const missing = missingPackages(plan.npm.map((item) => item.published), (name) => npm(["view", name, "name", "--registry", PUBLIC_NPM_REGISTRY], { env }));
    if (missing.length > 0) throw new Error(`${missing.join(", ")} not on npm yet, and trusted publishing cannot create a package: the owner bootstraps each one first (docs/maintainers/CI-SECURITY.md, owner step 4); nothing was published`);
    for (const item of plan.npm) {
      const file = join(resolve(flags.release), "npm", item.tarball);
      const sha256 = sha256File(file);
      if (sha256 !== item.sha256) throw new Error(`${item.tarball} has sha256 ${sha256}; the plan says ${item.sha256}`);
      const label = `${item.published}@${item.version}`;
      const view = npm(["view", label, "dist.integrity", "--registry", PUBLIC_NPM_REGISTRY], { env });
      const published = view.status === 0 ? view.stdout.trim() : "";
      if (published) {
        if (published !== item.integrity) throw new Error(`${label} is already on npm with integrity ${published}, not the plan's ${item.integrity}`);
        console.log(`publish-npm: ${label} is already on npm with these bytes; skipped`);
        continue;
      }
      if (!/E404|404 Not Found/.test(view.stderr)) throw new Error(`could not tell whether ${label} is on npm: ${view.stderr.trim().split("\n").pop()}`);
      const result = npm(["publish", file, "--provenance", "--access", "public", "--registry", PUBLIC_NPM_REGISTRY], { env });
      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);
      if (result.status !== 0) throw new Error(`npm publish ${label} exited ${result.status}`);
      console.log(`publish-npm: published ${label} with provenance`);
    }
  } catch (error) {
    console.error(`publish-npm: ${error.message}`);
    process.exitCode = 1;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
