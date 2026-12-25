#!/usr/bin/env node
// The npm step of publish.yml's publish-npm job, after verify-approval.mjs passed: publish each
// tarball of the plan, in the plan's order, with npm trusted publishing and provenance.
//
//   node scripts/ci/publish/publish-npm.mjs --plan <plan.json> --release <dir>
//
// No registry token exists anywhere: npm-upload.mjs exchanges the job's OIDC token for a short-lived
// publish credential, and npm.com accepts it only for the trusted publisher the owner registered (this
// repository, publish.yml, environment npm-publish). The script refuses when a long-lived token is in the
// environment or when the job has no OIDC endpoint.
//
// It reads everything before it publishes anything: every tarball against the plan's digest, and npm's
// document of every package. A version already on npm with the plan's integrity is skipped (a re-run after
// a partial publish); with any other integrity it is refused. npm has no pending trusted publisher: one can
// be added only to a package that exists, so the script refuses when a package of the plan is not on npm
// yet, naming the owner's one-time bootstrap (docs/maintainers/CI-SECURITY.md, owner step 4).
//
// npm shows a large package only minutes after it took the upload, and a small one sooner. A package that npm
// shows before the core library it needs cannot be installed, so the core library goes first, and the run waits
// until npm shows it before it uploads anything that needs another package of the release. The CLI needs none and
// does not wait. The wait has a limit and never fails the run: after it the rest is published anyway.
// Exit 0 all published; 1 refused or a publish failed; 2 usage.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseFlags, REPO_ROOT, sha256File } from "./lib.mjs";
import { packageDocument, RETRY } from "./npm-upload.mjs";
import { coreLibrary } from "./plan.mjs";

const HERE = join(REPO_ROOT, "scripts", "ci", "publish");
const TOKEN_VARIABLES = ["NODE_AUTH_TOKEN", "NPM_TOKEN", "NPM_CONFIG__AUTH", "NPM_CONFIG__AUTHTOKEN", "npm_config__auth", "npm_config__authToken"];

/** Reasons this environment may not publish. Pure. */
export function environmentRefusals(env) {
  const reasons = [];
  const tokens = TOKEN_VARIABLES.filter((name) => env[name]);
  if (tokens.length > 0) reasons.push(`${tokens.join(", ")} is set: publishing uses trusted publishing only, never a stored token`);
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) reasons.push("this job has no OIDC endpoint (id-token: write), so trusted publishing cannot authenticate");
  return reasons;
}

/** How long one run waits for npm in all, and how often it looks. The job itself may take 30 minutes. */
export const WAIT = { limitMs: 15 * 60 * 1000, everyMs: 15 * 1000 };

/** Whether the installed libnpmpublish is the one package.json pins. */
function assertPinnedLibrary() {
  const file = join(HERE, "node_modules", "libnpmpublish", "package.json");
  const pinned = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8")).dependencies.libnpmpublish;
  const installed = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).version : "not installed";
  if (installed !== pinned) throw new Error(`libnpmpublish is ${installed}, not ${pinned} (run npm ci --ignore-scripts --prefix scripts/ci/publish)`);
}

const STABLE = /^(\d+)\.(\d+)\.(\d+)$/;

/** Whether release version `a` is higher than `b` (both x.y.z). */
function isHigher(a, b) {
  const [left, right] = [a, b].map((version) => STABLE.exec(version).slice(1).map(Number));
  const at = left.findIndex((part, i) => part !== right[i]);
  return at !== -1 && left[at] > right[at];
}

/**
 * What to do with one item of the plan, from npm's document of its package: "skip" when npm holds
 * these bytes, "publish" when it does not hold the version. Throws when npm holds other bytes, or when
 * the publish would move the `latest` tag to a pre-release or back to an older version. Pure.
 */
export function decide(item, document) {
  const label = `${item.published}@${item.version}`;
  if (Object.hasOwn(document.versions, item.version)) {
    const published = document.versions[item.version]?.dist?.integrity;
    if (!published) throw new Error(`${label} is on npm without an integrity to compare`);
    if (published !== item.integrity) throw new Error(`${label} is already on npm with integrity ${published}, not the plan's ${item.integrity}`);
    return "skip";
  }
  if (!STABLE.test(item.version)) throw new Error(`${label} is a pre-release, which must not become npm's latest`);
  const higher = Object.keys(document.versions).find((version) => STABLE.test(version) && !document.versions[version].deprecated && isHigher(version, item.version));
  if (higher) throw new Error(`${label} would become npm's latest although ${higher} is already published`);
  return "publish";
}

/**
 * The plan's items with what to do for each. `read(name)` resolves to npm's document of a package, or
 * null when npm has none; it throws when that is unclear, which refuses the run.
 */
export async function decideAll(items, read) {
  const documents = new Map();
  for (const { published } of items) if (!documents.has(published)) documents.set(published, await read(published));
  const missing = [...documents].filter(([, document]) => document === null).map(([name]) => name);
  if (missing.length > 0) throw new Error(`${missing.join(", ")} not on npm yet, and trusted publishing cannot create a package: the owner bootstraps each one first (docs/maintainers/CI-SECURITY.md, owner step 4)`);
  return items.map((item) => ({ ...item, action: decide(item, documents.get(item.published)) }));
}

/** npm's document of a package as `npm install` reads it, asked once and briefly: untilShown asks again. */
export function shownDocument(name, fetchImpl = fetch) {
  const asInstalled = (url, init) => fetchImpl(url, { ...init, headers: { accept: "application/vnd.npm.install-v1+json" }, signal: AbortSignal.timeout(20_000) });
  return packageDocument(name, { retry: { ...RETRY, retries: 0 }, fetchImpl: asInstalled });
}

/**
 * Waits until npm shows every one of `items`, for `limitMs` at most. An unclear answer counts as "not yet".
 * It never throws, because these packages are uploaded already: resolves to whether npm shows them all.
 */
export async function untilShown(items, read, { limitMs, everyMs, now = Date.now, pause = sleep, log = console.log } = WAIT) {
  const names = (list) => list.map((item) => `${item.published}@${item.version}`).join(", ");
  const start = now();
  let hidden = items;
  for (let look = 0; ; look += 1) {
    const documents = await Promise.all(hidden.map((item) => Promise.resolve(item.published).then(read).catch(() => null)));
    hidden = hidden.filter((item, i) => !Object.hasOwn(documents[i]?.versions ?? {}, item.version));
    const passed = now() - start;
    if (hidden.length === 0) {
      log(`publish-npm: npm shows ${names(items)} after ${Math.round(passed / 1000)} s`);
      return true;
    }
    if (passed + everyMs > limitMs) {
      log(`publish-npm: npm does not show ${names(hidden)} after ${Math.round(passed / 1000)} s; going on. What needs it cannot be installed until npm does`);
      return false;
    }
    if (look === 0) log(`publish-npm: waiting until npm shows ${names(hidden)}, ${Math.round(limitMs / 60_000)} minutes at most`);
    await pause(everyMs);
  }
}

/**
 * Uploads every item of the plan that npm does not show yet, in the plan's order. Once the core library is
 * uploaded, the first item that needs another package of the release waits until npm shows the core library
 * and what this run uploaded before it.
 *
 * A failed upload ends the run until the core library is up. After it, it holds back only what needs the failed
 * package, and the run ends red with every name: in a run that is started again, npm refuses a package it has
 * taken and does not show yet, such as the CLI, and the libraries must still get there.
 */
export async function publishAll(items, core, { upload, wait, log = console.log }) {
  const again = "run the job again once the cause is fixed and npm shows what is uploaded: only what it shows is skipped";
  const uploaded = [];
  const missing = new Map();
  let unseen = [];
  let coreIsUp = false;
  for (const item of items) {
    const label = `${item.published}@${item.version}`;
    const lacks = item.needs.filter((name) => missing.has(name));
    if (item.action === "skip") log(`publish-npm: ${label} is already on npm with these bytes; skipped`);
    else if (lacks.length > 0) missing.set(item.published, `${label} was left out because it needs ${lacks.join(" and ")}`);
    else {
      if (unseen.length > 0 && item.needs.length > 0) {
        await wait(unseen);
        unseen = [];
      }
      try {
        await upload(item);
        uploaded.push(item);
      } catch (error) {
        if (!coreIsUp) throw new Error(`${error.message}; ${again}`);
        missing.set(item.published, error.message);
      }
    }
    if (item.published === core) {
      coreIsUp = true;
      unseen = [...uploaded];
    }
  }
  if (missing.size > 0) throw new Error(`${[...missing.values()].join("; ")}; ${again}`);
}

/**
 * The environment of npm-upload.mjs. The provenance statement is built from the runner's own variables
 * (GITHUB_REPOSITORY_ID, GITHUB_WORKFLOW_REF, RUNNER_ENVIRONMENT and more), so every GITHUB_*, RUNNER_*
 * and ACTIONS_* variable passes through, except the two that hold another credential; nothing else does. Pure.
 */
export function uploadEnvironment(env, home) {
  const clean = { PATH: env.PATH, HOME: home, TMPDIR: home };
  for (const [name, value] of Object.entries(env)) {
    if (/^(GITHUB|RUNNER|ACTIONS)_/.test(name) && value && !["GITHUB_TOKEN", "ACTIONS_RUNTIME_TOKEN"].includes(name)) clean[name] = value;
  }
  return clean;
}

async function main() {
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
  const tarballOf = (item) => join(resolve(flags.release), "npm", item.tarball);
  const home = mkdtempSync(join(tmpdir(), "omega-publish-npm-"));
  let uploads = 0;
  try {
    assertPinnedLibrary();
    for (const item of plan.npm) {
      const sha256 = sha256File(tarballOf(item));
      if (sha256 !== item.sha256) throw new Error(`${item.tarball} has sha256 ${sha256}; the plan says ${item.sha256}`);
    }
    const upload = (item) => {
      const label = `${item.published}@${item.version}`;
      uploads += 1;
      const args = [join(HERE, "npm-upload.mjs"), "--tarball", tarballOf(item), "--integrity", item.integrity];
      const result = spawnSync(process.execPath, args, { env: uploadEnvironment(process.env, home), stdio: ["ignore", "inherit", "inherit"] });
      if (result.status !== 0) throw new Error(`publishing ${label} failed`);
      console.log(`publish-npm: published ${label} with provenance`);
    };
    const wait = (items) => untilShown(items, (name) => shownDocument(name));
    await publishAll(await decideAll(plan.npm, packageDocument), coreLibrary(plan.names), { upload, wait });
  } catch (error) {
    console.error(`publish-npm: ${error.message}${uploads === 0 ? "; nothing was published" : ""}`);
    process.exitCode = 1;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
