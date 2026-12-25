#!/usr/bin/env node
// The publish plan: exactly which bytes publish.yml may put on npm, checked before any
// publish job starts (the build job writes it; the publish jobs re-verify each digest against it).
//
//   node scripts/ci/publish/plan.mjs --release <dir> --version <x.y.z> --out <plan.json> [--distribution <file>]
//
// <dir> is the release build's output: npm/MANIFEST.json and the tarballs it lists (written by
// scripts/release/build-release.mjs). Every published name derives from release/distribution.json.
// The publish plan accepts npm artifacts only.
// Exit 0 with the plan written; 1 refused (every reason printed); 2 usage.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFlags, REPO_ROOT, sha256File } from "./lib.mjs";
import { PUBLIC_NPM_REGISTRY } from "../../release/coordinates.mjs";

export { PUBLIC_NPM_REGISTRY };
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function heldBy(patterns, name) {
  return patterns.some((pattern) => (pattern.endsWith("/*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern));
}

/** The published name of the core library, which most other packages of a release need. */
export const coreLibrary = (names) => `${names.npm}-core`;

/** The packages of this release that an install of `item` takes from npm. Pure. */
const neededBy = (item, names) => Object.keys(item.dependencies ?? {}).filter((dep) => names.has(dep)).sort();

/**
 * Libraries before what depends on them: `first` with what it needs, then what needs nothing of this release (the
 * CLI, which holds what it runs on, at the front), then the rest. Throws on a dependency cycle. Pure.
 */
export function publishOrder(packages, first) {
  const names = new Set(packages.map((item) => item.published));
  const done = new Set();
  const order = [];
  const visit = (item, path) => {
    if (done.has(item.published)) return;
    if (path.includes(item.published)) throw new Error(`dependency cycle: ${[...path, item.published].join(" -> ")}`);
    for (const dep of neededBy(item, names)) {
      visit(packages.find((other) => other.published === dep), [...path, item.published]);
    }
    done.add(item.published);
    order.push(item);
  };
  const rank = (item) => {
    if (item.published === first) return 0;
    const alone = neededBy(item, names).length === 0;
    return item.kind === "cli" ? (alone ? 1 : 4) : alone ? 2 : 3;
  };
  const sorted = [...packages].sort((a, b) => rank(a) - rank(b) || a.published.localeCompare(b.published));
  for (const item of sorted) visit(item, []);
  return order;
}

/**
 * Every reason the release may not publish, and the plan when there is none. `readTarManifest`
 * returns the package.json inside a tarball (injectable for tests). Pure apart from file reads.
 */
export function buildPlan({ releaseDir, version, distribution, sourceSha, readTarManifest }) {
  const problems = [];
  const names = distribution?.names ?? {};
  const held = { npm: distribution?.thirdPartyHeld?.npm ?? ["@omega/*"] };
  if (!SEMVER.test(version ?? "")) problems.push(`version ${JSON.stringify(version)} is not x.y.z`);
  if (typeof names.npm !== "string") problems.push("release/distribution.json is missing required coordinate fields");
  if (Object.prototype.hasOwnProperty.call(names, "pypi")) problems.push("Omega has no Python distribution; remove the legacy Python coordinate");
  const manifestPath = join(releaseDir, "npm", "MANIFEST.json");
  if (!existsSync(manifestPath)) return { problems: [...problems, `${manifestPath} does not exist; cannot construct a publish plan`] };
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.version !== version) problems.push(`the release was built as ${manifest.version}, not ${version}`);
  if (manifest.sourceTree !== "clean") problems.push(`the release was built from a ${manifest.sourceTree} tree; only a clean commit publishes`);
  if (sourceSha && manifest.sourceCommit !== sourceSha) problems.push(`the release was built from ${manifest.sourceCommit}, not ${sourceSha}`);
  if (manifest.names?.npm !== names.npm) problems.push("the release was built under other names than release/distribution.json holds");
  if (manifest.names && Object.prototype.hasOwnProperty.call(manifest.names, "pypi")) problems.push("the release manifest contains a removed Python coordinate");
  const npm = [];
  for (const item of manifest.packages ?? []) {
    const label = `${item.published}@${item.version}`;
    const derived = item.published === names.npm || String(item.published).startsWith(`${names.npm}-`);
    if (heldBy(held.npm, item.published)) problems.push(`${label} is a third-party-held name`);
    else if (!derived) problems.push(`${label} does not derive from ${names.npm}`);
    if (item.version !== version) problems.push(`${label} is not version ${version}`);
    const file = join(releaseDir, "npm", item.tarball ?? "");
    if (!item.tarball || !existsSync(file)) {
      problems.push(`${label}: tarball ${item.tarball} is missing`);
      continue;
    }
    const sha256 = sha256File(file);
    if (sha256 !== item.sha256) problems.push(`${label}: ${item.tarball} has sha256 ${sha256}, the MANIFEST says ${item.sha256}`);
    const inner = readTarManifest(file);
    if (inner.name !== item.published || inner.version !== version) problems.push(`${label}: the tarball's package.json says ${inner.name}@${inner.version}`);
    if (inner.private === true) problems.push(`${label} is private: true`);
    const registry = inner.publishConfig?.registry;
    if (registry !== undefined && registry !== PUBLIC_NPM_REGISTRY) problems.push(`${label} was staged for ${registry}; restage it for ${PUBLIC_NPM_REGISTRY} at the launch gate`);
    for (const dep of Object.keys(inner.dependencies ?? {})) if (heldBy(held.npm, dep)) problems.push(`${label} depends on the third-party-held ${dep}`);
    npm.push({ published: item.published, version, kind: item.kind, tarball: item.tarball, sha256, integrity: item.integrity, dependencies: inner.dependencies ?? {} });
  }
  if (npm.length === 0) problems.push("the MANIFEST lists no npm package");
  const pypi = [];
  const pypiDir = join(releaseDir, "pypi");
  if (existsSync(pypiDir) && readdirSync(pypiDir).length > 0) problems.push("Unexpected artifacts in the pypi directory; the publish plan accepts npm artifacts only");
  if (problems.length > 0) return { problems };
  const inRelease = new Set(npm.map((item) => item.published));
  const planned = publishOrder(npm, coreLibrary(names)).map(({ dependencies, ...rest }) => ({ ...rest, needs: neededBy({ dependencies }, inRelease) }));
  return { problems, plan: { schemaVersion: 1, version, sourceCommit: manifest.sourceCommit, names, npm: planned, pypi } };
}

export function tarManifest(file) {
  return JSON.parse(execFileSync("tar", ["-xzOf", file, "package/package.json"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
}

function main() {
  let flags;
  try {
    flags = parseFlags(process.argv.slice(2), ["release", "version", "out"], ["distribution"]);
  } catch (error) {
    console.error(`publish plan: ${error.message}`);
    process.exit(2);
  }
  const distributionFile = resolve(flags.distribution ?? join(REPO_ROOT, "release", "distribution.json"));
  if (!existsSync(distributionFile)) {
    console.error(`publish plan: refused: ${distributionFile} does not exist, so no published name is configured`);
    process.exit(1);
  }
  const result = buildPlan({
    releaseDir: resolve(flags.release),
    version: flags.version,
    distribution: JSON.parse(readFileSync(distributionFile, "utf8")),
    sourceSha: process.env.GITHUB_SHA,
    readTarManifest: tarManifest,
  });
  if (result.problems.length > 0) {
    for (const problem of result.problems) console.error(`publish plan: refused: ${problem}`);
    process.exit(1);
  }
  writeFileSync(resolve(flags.out), `${JSON.stringify(result.plan, null, 2)}\n`);
  console.log(`publish plan: ${result.plan.npm.map((item) => item.published).join(", ")} at ${flags.version}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
